use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_protocol::{ResolveScopedSecretsParams, SecretStage};
use harpia_vault::VaultManager;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::process::Command;
use zeroize::Zeroizing;

const DEFAULT_GH_TIMEOUT_SECS: u64 = 30;
const DEFAULT_GIT_TIMEOUT_SECS: u64 = 10;
const MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
const REQUIRED_GH_SCOPES: &[&str] = &["repo", "read:org"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubRepoSlug {
    pub owner: String,
    pub repo: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

impl GitHubRepoSlug {
    pub fn name_with_owner(&self) -> String {
        format!("{}/{}", self.owner, self.repo)
    }

    pub fn host_str(&self) -> &str {
        self.host
            .as_deref()
            .filter(|h| !h.is_empty())
            .unwrap_or("github.com")
    }

    pub fn repo_flag_value(&self) -> String {
        let host = self.host_str();
        if host.eq_ignore_ascii_case("github.com") {
            self.name_with_owner()
        } else {
            format!("{host}/{}/{}", self.owner, self.repo)
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct CreatePrParams {
    pub base: String,
    pub head: Option<String>,
    pub title: String,
    pub body: Option<String>,
    pub draft: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ListWorkItemsParams {
    pub limit: Option<u32>,
    pub query: Option<String>,
    pub page: Option<u32>,
}

#[derive(Debug, Clone, Default)]
pub struct AddPrReviewCommentParams {
    pub pr_number: u64,
    pub commit_id: String,
    pub path: String,
    pub line: u64,
    pub start_line: Option<u64>,
    pub body: String,
    pub pr_repo: Option<GitHubRepoSlug>,
}

#[derive(Debug, Clone, Default)]
pub struct PrFileContentsParams {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
    pub head_sha: String,
    pub base_sha: String,
    pub pr_repo: Option<GitHubRepoSlug>,
}

#[derive(Debug, Clone, Default)]
pub struct PrCheckDetailsParams {
    pub check_run_id: Option<u64>,
    pub workflow_run_id: Option<u64>,
    pub check_name: Option<String>,
    pub url: Option<String>,
    pub pr_repo: Option<GitHubRepoSlug>,
}

#[derive(Debug, Clone, Default)]
pub struct CreationEligibilityParams {
    pub branch: String,
    pub base: Option<String>,
    pub worktree_path: Option<String>,
    pub has_uncommitted_changes: Option<bool>,
    pub has_upstream: Option<bool>,
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
    pub linked_github_pr: Option<u64>,
    pub fallback_github_pr: Option<u64>,
}

#[derive(Debug, Clone, Default)]
pub struct ProjectViewTableParams {
    pub owner: String,
    pub owner_type: String,
    pub project_number: u64,
    pub host: Option<String>,
    pub view_id: Option<String>,
    pub view_number: Option<u64>,
    pub view_name: Option<String>,
    pub query_override: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CommandOutput {
    pub status_code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Executes GitHub CLI (`gh`) and `git` commands directly via `argv[]` without a shell.
#[derive(Debug, Clone)]
pub struct GithubCliClient {
    timeout: Duration,
    env_overrides: BTreeMap<String, Zeroizing<String>>,
    default_host: Option<String>,
}

impl Default for GithubCliClient {
    fn default() -> Self {
        Self::new()
    }
}

impl GithubCliClient {
    pub fn new() -> Self {
        Self {
            timeout: Duration::from_secs(DEFAULT_GH_TIMEOUT_SECS),
            env_overrides: BTreeMap::new(),
            default_host: None,
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn with_env(mut self, env_overrides: BTreeMap<String, Zeroizing<String>>) -> Self {
        for (k, v) in env_overrides {
            if is_allowed_gh_env_key(&k) {
                self.env_overrides.insert(k, v);
            }
        }
        self
    }

    pub fn with_token(mut self, token: Zeroizing<String>, host: Option<&str>) -> Self {
        let key = match host.map(str::trim) {
            Some(h)
                if !h.is_empty()
                    && !h.eq_ignore_ascii_case("github.com")
                    && !h.eq_ignore_ascii_case("github.localhost")
                    && !h.to_ascii_lowercase().ends_with(".ghe.com") =>
            {
                "GH_ENTERPRISE_TOKEN"
            }
            _ => "GH_TOKEN",
        };
        self.env_overrides.insert(key.to_owned(), token);
        if let Some(h) = host.map(str::trim).filter(|s| !s.is_empty()) {
            self.default_host = Some(h.to_ascii_lowercase());
        }
        self
    }

    /// Hydrates optional `GH_TOKEN` / `GITHUB_TOKEN` / `GH_ENTERPRISE_TOKEN` / `GH_HOST` /
    /// `GH_CONFIG_DIR` from Harpia's sealed secret store when configured.
    pub fn from_vault(
        vault: &VaultManager,
        project_id: Option<String>,
        folder_path: Option<String>,
    ) -> Self {
        let mut client = Self::new();
        let params = ResolveScopedSecretsParams {
            project_id,
            folder_path,
            stage: Some(SecretStage::Runtime),
            for_agent: Some(false),
        };
        if let Ok((resolved, _)) = vault.secrets.resolve_values_internal(&params) {
            for (k, v) in resolved {
                if is_allowed_gh_env_key(&k) {
                    client.env_overrides.insert(k, v);
                }
            }
        }
        client
    }

    fn scrub_secrets(&self, raw: &str) -> String {
        let mut out = raw.to_owned();
        for val in self.env_overrides.values() {
            if val.len() >= 8 && out.contains(val.as_str()) {
                out = out.replace(val.as_str(), "[REDACTED]");
            }
        }
        out
    }

    async fn run_gh(&self, args: &[String], cwd: Option<&Path>) -> Result<CommandOutput, String> {
        validate_argv(args, true)?;
        let mut cmd = Command::new("gh");
        cmd.args(args);
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());
        cmd.env("GH_PROMPT_DISABLED", "1");
        cmd.env("NO_COLOR", "1");
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        for (k, v) in &self.env_overrides {
            cmd.env(k, v.as_str());
        }
        #[cfg(windows)]
        {
            cmd.creation_flags(0x0800_0000);
        }

        let child = cmd.spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "gh CLI not found on PATH".to_owned()
            } else {
                format!("failed to spawn gh: {e}")
            }
        })?;

        let output = tokio::time::timeout(self.timeout, child.wait_with_output())
            .await
            .map_err(|_| format!("gh command timed out after {}s", self.timeout.as_secs()))?
            .map_err(|e| format!("failed to wait on gh: {e}"))?;

        let stdout_bytes = if output.stdout.len() > MAX_OUTPUT_BYTES {
            &output.stdout[..MAX_OUTPUT_BYTES]
        } else {
            &output.stdout
        };
        let stderr_bytes = if output.stderr.len() > MAX_OUTPUT_BYTES {
            &output.stderr[..MAX_OUTPUT_BYTES]
        } else {
            &output.stderr
        };
        let stdout = self.scrub_secrets(&String::from_utf8_lossy(stdout_bytes));
        let stderr = self.scrub_secrets(&String::from_utf8_lossy(stderr_bytes));
        let status_code = output.status.code().unwrap_or(-1);

        Ok(CommandOutput {
            status_code,
            stdout,
            stderr,
        })
    }

    async fn run_gh_checked(&self, args: &[String], cwd: Option<&Path>) -> Result<String, String> {
        let out = self.run_gh(args, cwd).await?;
        if out.status_code != 0 {
            let detail = first_non_empty(&[&out.stderr, &out.stdout])
                .unwrap_or("gh command exited with non-zero status");
            return Err(detail.to_owned());
        }
        Ok(out.stdout)
    }

    async fn run_gh_json(&self, args: &[String], cwd: Option<&Path>) -> Result<Value, String> {
        let stdout = self.run_gh_checked(args, cwd).await?;
        let trimmed = stdout.trim();
        if trimmed.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(trimmed).map_err(|e| format!("failed to parse gh JSON output: {e}"))
    }

    async fn run_gh_graphql(
        &self,
        query: &str,
        string_fields: &[(&str, &str)],
        typed_fields: &[(&str, String)],
        host: Option<&str>,
    ) -> Result<Value, String> {
        let mut args = vec!["api".to_owned(), "graphql".to_owned()];
        if let Some(h) = host
            .or(self.default_host.as_deref())
            .filter(|h| !h.is_empty() && !h.eq_ignore_ascii_case("github.com"))
        {
            validate_hostname(h)?;
            args.push("--hostname".to_owned());
            args.push(h.to_owned());
        }
        args.push("-f".to_owned());
        args.push(format!("query={query}"));
        for (k, v) in string_fields {
            validate_graphql_var_name(k)?;
            args.push("-f".to_owned());
            args.push(format!("{k}={v}"));
        }
        for (k, v) in typed_fields {
            validate_graphql_var_name(k)?;
            args.push("-F".to_owned());
            args.push(format!("{k}={v}"));
        }
        let val = self.run_gh_json(&args, None).await?;
        if let Some(errors) = val.get("errors").and_then(Value::as_array)
            && !errors.is_empty()
            && val.get("data").is_none_or(Value::is_null)
        {
            let msg = errors
                .first()
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("GitHub GraphQL error");
            return Err(msg.to_owned());
        }
        Ok(val)
    }

    fn apply_host_flag(&self, args: &mut Vec<String>, host: Option<&str>) -> Result<(), String> {
        if let Some(h) = host
            .or(self.default_host.as_deref())
            .filter(|h| !h.is_empty() && !h.eq_ignore_ascii_case("github.com"))
        {
            validate_hostname(h)?;
            args.push("--hostname".to_owned());
            args.push(h.to_owned());
        }
        Ok(())
    }

    async fn resolve_effective_slug(
        &self,
        repo_path: Option<&str>,
        explicit: Option<&GitHubRepoSlug>,
    ) -> Result<GitHubRepoSlug, String> {
        if let Some(slug) = explicit {
            validate_slug(slug)?;
            return Ok(slug.clone());
        }
        let path = repo_path
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "repoPath or owner/repo is required".to_owned())?;
        resolve_repo_slug(path)
            .await?
            .ok_or_else(|| format!("no GitHub origin remote found for '{path}'"))
    }

    pub async fn viewer(&self) -> Result<Value, String> {
        let mut args = vec!["api".to_owned(), "user".to_owned()];
        self.apply_host_flag(&mut args, None)?;
        let out = self.run_gh(&args, None).await?;
        if out.status_code != 0 {
            return Ok(Value::Null);
        }
        let raw: Value = serde_json::from_str(out.stdout.trim())
            .map_err(|e| format!("failed to parse viewer JSON: {e}"))?;
        let login = raw
            .get("login")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if login.is_empty() {
            return Ok(Value::Null);
        }
        let email = raw
            .get("email")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        Ok(json!({
            "login": login,
            "email": email
        }))
    }

    pub async fn diagnose_auth(&self, required_host: Option<&str>) -> Result<Value, String> {
        let mut args = vec!["auth".to_owned(), "status".to_owned()];
        if let Some(host) = required_host.map(str::trim).filter(|s| !s.is_empty()) {
            validate_hostname(host)?;
            args.push("--hostname".to_owned());
            args.push(host.to_owned());
        }
        let env_token_in_process = detect_env_token_source(&self.env_overrides);
        let out = match self.run_gh(&args, None).await {
            Ok(o) => o,
            Err(e) if e.contains("not found on PATH") => {
                return Ok(json!({
                    "ghAvailable": false,
                    "activeAccount": null,
                    "accounts": [],
                    "envTokenInProcess": env_token_in_process,
                    "missingScopes": REQUIRED_GH_SCOPES,
                    "requiredScopes": REQUIRED_GH_SCOPES,
                    "hasKeyringFallback": false,
                    "requiredHost": required_host,
                    "requiredHostAuthenticated": required_host.map(|_| false),
                }));
            }
            Err(e) => return Err(e),
        };

        let combined = format!("{}\n{}", out.stdout, out.stderr);
        let accounts = parse_gh_auth_status(&combined);
        let active_account = accounts
            .iter()
            .find(|a| a.get("active").and_then(Value::as_bool) == Some(true))
            .cloned()
            .or_else(|| accounts.first().cloned());

        let active_scopes: Vec<String> = active_account
            .as_ref()
            .and_then(|a| a.get("scopes"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();

        let missing_scopes: Vec<&str> = if active_account.is_none() {
            REQUIRED_GH_SCOPES.to_vec()
        } else {
            REQUIRED_GH_SCOPES
                .iter()
                .copied()
                .filter(|req| !active_scopes.iter().any(|s| s.eq_ignore_ascii_case(req)))
                .collect()
        };

        let has_keyring_fallback = accounts
            .iter()
            .any(|a| a.get("source").and_then(Value::as_str) == Some("keyring"));

        let required_host_authenticated = required_host.map(|h| {
            let h_low = h.trim().to_ascii_lowercase();
            accounts.iter().any(|a| {
                a.get("host")
                    .and_then(Value::as_str)
                    .is_some_and(|ah| ah.eq_ignore_ascii_case(&h_low))
            })
        });

        Ok(json!({
            "ghAvailable": true,
            "activeAccount": active_account,
            "accounts": accounts,
            "envTokenInProcess": env_token_in_process,
            "missingScopes": missing_scopes,
            "requiredScopes": REQUIRED_GH_SCOPES,
            "hasKeyringFallback": has_keyring_fallback,
            "requiredHost": required_host,
            "requiredHostAuthenticated": required_host_authenticated,
        }))
    }

    pub async fn rate_limit(&self) -> Result<Value, String> {
        let mut args = vec!["api".to_owned(), "rate_limit".to_owned()];
        self.apply_host_flag(&mut args, None)?;
        match self.run_gh_json(&args, None).await {
            Ok(raw) => {
                let resources = raw.get("resources").unwrap_or(&Value::Null);
                let bucket = |name: &str| {
                    let b = resources.get(name).unwrap_or(&Value::Null);
                    json!({
                        "remaining": b.get("remaining").and_then(Value::as_u64).unwrap_or(0),
                        "limit": b.get("limit").and_then(Value::as_u64).unwrap_or(0),
                        "resetAt": b.get("reset").and_then(Value::as_u64).unwrap_or(0),
                    })
                };
                Ok(json!({
                    "ok": true,
                    "snapshot": {
                        "core": bucket("core"),
                        "search": bucket("search"),
                        "graphql": bucket("graphql"),
                        "fetchedAt": now_unix_ms(),
                    }
                }))
            }
            Err(error) => Ok(json!({
                "ok": false,
                "error": error
            })),
        }
    }

    pub async fn repo_slug(&self, repo_path: &str) -> Result<Value, String> {
        match resolve_repo_slug(repo_path).await? {
            Some(slug) => serde_json::to_value(slug).map_err(|e| e.to_string()),
            None => Ok(Value::Null),
        }
    }

    pub async fn repo_upstream(&self, repo_path: &str) -> Result<Value, String> {
        match resolve_remote_slug(repo_path, "upstream").await? {
            Some(slug) => serde_json::to_value(slug).map_err(|e| e.to_string()),
            None => Ok(Value::Null),
        }
    }

    pub async fn repo_issue_source(&self, repo_path: &str) -> Result<Value, String> {
        let upstream = resolve_remote_slug(repo_path, "upstream").await?;
        let origin = resolve_repo_slug(repo_path).await?;
        let source = upstream.or(origin);
        Ok(json!({
            "source": source
        }))
    }

    pub async fn pr_for_branch(
        &self,
        repo_path: &str,
        branch: &str,
        linked_pr_number: Option<u64>,
        fallback_pr_number: Option<u64>,
    ) -> Result<Value, String> {
        let slug = match resolve_repo_slug(repo_path).await? {
            Some(s) => s,
            None => return Ok(Value::Null),
        };
        let fields = "number,title,state,isDraft,url,updatedAt,mergeable,reviewDecision,autoMergeRequest,mergeStateStatus,headRefName,baseRefName,headRefOid,statusCheckRollup";
        if !branch.trim().is_empty() {
            validate_branch_name(branch)?;
            let args = vec![
                "pr".to_owned(),
                "list".to_owned(),
                "--repo".to_owned(),
                slug.repo_flag_value(),
                "--head".to_owned(),
                branch.trim().to_owned(),
                "--state".to_owned(),
                "all".to_owned(),
                "--limit".to_owned(),
                "10".to_owned(),
                "--json".to_owned(),
                fields.to_owned(),
            ];
            if let Ok(val) = self.run_gh_json(&args, Some(Path::new(repo_path))).await
                && let Some(arr) = val.as_array()
                && let Some(best) = select_best_pr_for_branch(arr)
            {
                return Ok(normalize_pr_info(best, &slug));
            }
        }

        for candidate in [linked_pr_number, fallback_pr_number].into_iter().flatten() {
            if candidate == 0 {
                continue;
            }
            let args = vec![
                "pr".to_owned(),
                "view".to_owned(),
                candidate.to_string(),
                "--repo".to_owned(),
                slug.repo_flag_value(),
                "--json".to_owned(),
                fields.to_owned(),
            ];
            if let Ok(val) = self.run_gh_json(&args, Some(Path::new(repo_path))).await
                && val.is_object()
            {
                return Ok(normalize_pr_info(&val, &slug));
            }
        }

        Ok(Value::Null)
    }

    pub async fn hosted_review_for_branch(
        &self,
        repo_path: &str,
        branch: &str,
        linked_pr: Option<u64>,
        fallback_pr: Option<u64>,
        report_read_outcome: bool,
    ) -> Result<Value, String> {
        let slug = resolve_repo_slug(repo_path).await?;
        let pr = self
            .pr_for_branch(repo_path, branch, linked_pr, fallback_pr)
            .await?;
        let review = if pr.is_object() {
            pr_info_to_hosted_review(&pr, slug.as_ref())
        } else {
            Value::Null
        };
        if report_read_outcome {
            Ok(json!({
                "review": review,
                "readOutcome": "provider"
            }))
        } else {
            Ok(review)
        }
    }

    pub async fn get_creation_eligibility(
        &self,
        repo_path: &str,
        params: &CreationEligibilityParams,
    ) -> Result<Value, String> {
        let slug = resolve_repo_slug(repo_path).await?;
        let Some(slug) = slug else {
            return Ok(json!({
                "provider": "unsupported",
                "review": null,
                "canCreate": false,
                "blockedReason": "unsupported_provider",
                "nextAction": null,
                "reviewLookupOutcome": "not_found",
                "stackedCreationSupported": false
            }));
        };

        let target_dir = params
            .worktree_path
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(repo_path);

        let branch = params.branch.trim();
        let default_base = match params
            .base
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(b) => Some(b.to_owned()),
            None => detect_default_branch(target_dir).await,
        };

        let existing_pr = self
            .pr_for_branch(
                repo_path,
                branch,
                params.linked_github_pr,
                params.fallback_github_pr,
            )
            .await;

        let (review_summary, lookup_outcome) = match existing_pr {
            Ok(v) if v.is_object() => {
                let state = v.get("state").and_then(Value::as_str).unwrap_or("");
                if state == "open" || state == "draft" {
                    (
                        Some(json!({
                            "number": v.get("number").and_then(Value::as_u64),
                            "url": v.get("url").and_then(Value::as_str).unwrap_or(""),
                        })),
                        "found",
                    )
                } else {
                    (None, "not_found")
                }
            }
            Ok(_) => (None, "not_found"),
            Err(_) => (None, "unavailable"),
        };

        let dirty = match params.has_uncommitted_changes {
            Some(v) => v,
            None => is_git_dirty(target_dir).await.unwrap_or(false),
        };

        let (blocked_reason, next_action): (Option<&str>, Option<&str>) =
            if review_summary.is_some() {
                (Some("existing_review"), Some("open_existing_review"))
            } else if branch.is_empty() || branch == "HEAD" {
                (Some("detached_head"), None)
            } else if default_base.as_deref() == Some(branch) {
                (Some("default_branch"), None)
            } else if dirty {
                (Some("dirty"), Some("commit"))
            } else if params.has_upstream == Some(false) {
                (Some("no_upstream"), Some("publish"))
            } else if params.behind.unwrap_or(0) > 0 {
                (Some("needs_sync"), Some("sync"))
            } else if params.ahead.unwrap_or(0) > 0 && params.has_upstream == Some(true) {
                (Some("needs_push"), Some("push"))
            } else {
                let viewer = self.viewer().await.unwrap_or(Value::Null);
                if viewer.is_null() {
                    (Some("auth_required"), Some("authenticate"))
                } else {
                    (None, None)
                }
            };

        let suggested_title = last_commit_subject(target_dir)
            .await
            .unwrap_or_else(|| branch.replace(['-', '_'], " "));

        let _ = slug;
        Ok(json!({
            "provider": "github",
            "review": review_summary,
            "canCreate": blocked_reason.is_none(),
            "blockedReason": blocked_reason,
            "nextAction": next_action,
            "reviewLookupOutcome": lookup_outcome,
            "defaultBaseRef": default_base,
            "head": if branch.is_empty() { Value::Null } else { json!(branch) },
            "title": suggested_title,
            "body": "",
            "stackedCreationSupported": true
        }))
    }

    pub async fn create_pr(
        &self,
        repo_path: &str,
        params: &CreatePrParams,
    ) -> Result<Value, String> {
        let slug = self.resolve_effective_slug(Some(repo_path), None).await?;
        let base = params.base.trim();
        let title = params.title.trim();
        if base.is_empty() || title.is_empty() {
            return Ok(json!({
                "ok": false,
                "code": "validation",
                "error": "Base branch and title are required to create a pull request.",
                "reason": "base_head_title_required"
            }));
        }
        validate_branch_name(base)?;

        let mut args = vec![
            "pr".to_owned(),
            "create".to_owned(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
            "--base".to_owned(),
            base.to_owned(),
            "--title".to_owned(),
            title.to_owned(),
            "--body".to_owned(),
            params.body.clone().unwrap_or_default(),
        ];
        if let Some(head) = params
            .head
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            validate_branch_name(head)?;
            if head == base {
                return Ok(json!({
                    "ok": false,
                    "code": "validation",
                    "error": "Head branch and base branch must differ.",
                    "reason": "same_base_branch"
                }));
            }
            args.push("--head".to_owned());
            args.push(head.to_owned());
        }
        if params.draft {
            args.push("--draft".to_owned());
        }

        let out = self.run_gh(&args, Some(Path::new(repo_path))).await?;
        if out.status_code != 0 {
            let err_msg = first_non_empty(&[&out.stderr, &out.stdout])
                .unwrap_or("Failed to create pull request.");
            let (code, reason) = classify_create_pr_error(err_msg);
            return Ok(json!({
                "ok": false,
                "code": code,
                "error": err_msg,
                "reason": reason
            }));
        }

        let url = extract_first_url(&out.stdout)
            .or_else(|| extract_first_url(&out.stderr))
            .unwrap_or_default();
        let number = parse_number_from_github_url(&url).unwrap_or(0);
        if number == 0 || url.is_empty() {
            return Ok(json!({
                "ok": false,
                "code": "unknown_completion",
                "error": "Pull request command succeeded but no PR URL was returned.",
                "reason": "creation_unconfirmed"
            }));
        }

        Ok(json!({
            "ok": true,
            "number": number,
            "url": url
        }))
    }

    pub async fn create_stacked_pr(
        &self,
        repo_path: &str,
        params: &CreatePrParams,
    ) -> Result<Value, String> {
        let parent_pr = self
            .pr_for_branch(repo_path, &params.base, None, None)
            .await?;
        if !parent_pr.is_object() {
            return Ok(json!({
                "ok": false,
                "code": "validation",
                "error": format!("No parent pull request found for base branch '{}'.", params.base),
                "reason": "base_not_on_remote",
                "base": params.base
            }));
        }
        let parent_number = parent_pr.get("number").and_then(Value::as_u64).unwrap_or(0);
        let parent_url = parent_pr
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();

        let created = self.create_pr(repo_path, params).await?;
        if created.get("ok").and_then(Value::as_bool) != Some(true) {
            return Ok(created);
        }

        Ok(json!({
            "ok": true,
            "number": created.get("number").and_then(Value::as_u64).unwrap_or(0),
            "url": created.get("url").and_then(Value::as_str).unwrap_or(""),
            "stackNumber": parent_number,
            "parentReview": {
                "number": parent_number,
                "url": parent_url
            }
        }))
    }

    pub async fn list_work_items(
        &self,
        repo_path: &str,
        params: &ListWorkItemsParams,
    ) -> Result<Value, String> {
        let origin = resolve_repo_slug(repo_path).await?;
        let upstream = resolve_remote_slug(repo_path, "upstream").await?;
        let Some(slug) = origin.clone().or_else(|| upstream.clone()) else {
            return Ok(json!({
                "items": [],
                "sources": {
                    "issues": null,
                    "prs": null,
                    "originCandidate": null,
                    "upstreamCandidate": null
                }
            }));
        };

        let limit = params.limit.unwrap_or(50).clamp(1, 200).to_string();
        let query = params
            .query
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let mut issue_args = vec![
            "issue".to_owned(),
            "list".to_owned(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
            "--state".to_owned(),
            "open".to_owned(),
            "--limit".to_owned(),
            limit.clone(),
            "--json".to_owned(),
            "number,title,state,url,labels,updatedAt,createdAt,author,assignees,comments"
                .to_owned(),
        ];
        if let Some(q) = query {
            issue_args.push("--search".to_owned());
            issue_args.push(q.to_owned());
        }

        let mut pr_args = vec![
            "pr".to_owned(),
            "list".to_owned(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
            "--state".to_owned(),
            "open".to_owned(),
            "--limit".to_owned(),
            limit,
            "--json".to_owned(),
            "number,title,state,isDraft,url,labels,updatedAt,createdAt,author,assignees,headRefName,baseRefName,headRefOid,additions,deletions,changedFiles,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,isCrossRepository,maintainerCanModify".to_owned(),
        ];
        if let Some(q) = query {
            pr_args.push("--search".to_owned());
            pr_args.push(q.to_owned());
        }

        let cwd = Some(Path::new(repo_path));
        let (issues_res, prs_res) = tokio::join!(
            self.run_gh_json(&issue_args, cwd),
            self.run_gh_json(&pr_args, cwd)
        );

        let mut items: Vec<Value> = Vec::new();
        let mut errors_map = serde_json::Map::new();

        match issues_res {
            Ok(Value::Array(arr)) => {
                for raw in arr {
                    items.push(normalize_issue_work_item(&raw, &slug));
                }
            }
            Ok(_) => {}
            Err(e) => {
                errors_map.insert("issues".to_owned(), classify_work_item_error(&e));
            }
        }

        match prs_res {
            Ok(Value::Array(arr)) => {
                for raw in arr {
                    items.push(normalize_pr_work_item(&raw, &slug));
                }
            }
            Ok(_) => {}
            Err(e) => {
                errors_map.insert("prs".to_owned(), classify_work_item_error(&e));
            }
        }

        items.sort_by(|a, b| {
            let ua = a.get("updatedAt").and_then(Value::as_str).unwrap_or("");
            let ub = b.get("updatedAt").and_then(Value::as_str).unwrap_or("");
            ub.cmp(ua)
        });

        let mut response = json!({
            "items": items,
            "sources": {
                "issues": slug,
                "prs": slug,
                "originCandidate": origin,
                "upstreamCandidate": upstream
            }
        });
        if !errors_map.is_empty()
            && let Some(obj) = response.as_object_mut()
        {
            obj.insert("errors".to_owned(), Value::Object(errors_map));
        }
        Ok(response)
    }

    pub async fn count_work_items(
        &self,
        repo_path: &str,
        query: Option<&str>,
    ) -> Result<Value, String> {
        let list = self
            .list_work_items(
                repo_path,
                &ListWorkItemsParams {
                    limit: Some(100),
                    query: query.map(ToOwned::to_owned),
                    page: None,
                },
            )
            .await?;
        let items = list
            .get("items")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        let issues = items
            .iter()
            .filter(|i| i.get("type").and_then(Value::as_str) == Some("issue"))
            .count();
        let prs = items
            .iter()
            .filter(|i| i.get("type").and_then(Value::as_str) == Some("pr"))
            .count();
        Ok(json!({
            "count": items.len(),
            "issues": issues,
            "prs": prs
        }))
    }

    pub async fn list_issues(&self, repo_path: &str, limit: Option<u32>) -> Result<Value, String> {
        let slug = match resolve_repo_slug(repo_path).await? {
            Some(s) => s,
            None => return Ok(json!([])),
        };
        let lim = limit.unwrap_or(50).clamp(1, 200).to_string();
        let args = vec![
            "issue".to_owned(),
            "list".to_owned(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
            "--state".to_owned(),
            "open".to_owned(),
            "--limit".to_owned(),
            lim,
            "--json".to_owned(),
            "number,title,state,url,labels".to_owned(),
        ];
        let raw = self.run_gh_json(&args, Some(Path::new(repo_path))).await?;
        let arr = raw.as_array().cloned().unwrap_or_default();
        let normalized: Vec<Value> = arr.iter().map(normalize_issue_info).collect();
        Ok(Value::Array(normalized))
    }

    pub async fn get_issue(
        &self,
        repo_path: Option<&str>,
        number: u64,
        owner_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        if number == 0 {
            return Ok(Value::Null);
        }
        let slug = self.resolve_effective_slug(repo_path, owner_repo).await?;
        let args = vec![
            "issue".to_owned(),
            "view".to_owned(),
            number.to_string(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
            "--json".to_owned(),
            "number,title,state,url,labels,body".to_owned(),
        ];
        match self.run_gh_json(&args, repo_path.map(Path::new)).await {
            Ok(raw) if raw.is_object() => Ok(normalize_issue_info(&raw)),
            Ok(_) | Err(_) => Ok(Value::Null),
        }
    }

    pub async fn get_work_item(
        &self,
        repo_path: &str,
        number: u64,
        item_type: Option<&str>,
    ) -> Result<Value, String> {
        let Some(slug) = resolve_repo_slug(repo_path).await? else {
            return Ok(Value::Null);
        };
        self.get_work_item_by_slug(&slug, number, item_type, Some(Path::new(repo_path)))
            .await
    }

    pub async fn get_work_item_by_owner_repo(
        &self,
        owner: &str,
        repo: &str,
        host: Option<&str>,
        number: u64,
        item_type: Option<&str>,
    ) -> Result<Value, String> {
        let slug = GitHubRepoSlug {
            owner: owner.trim().to_owned(),
            repo: repo.trim().to_owned(),
            host: host.map(|h| h.trim().to_owned()).filter(|h| !h.is_empty()),
        };
        validate_slug(&slug)?;
        self.get_work_item_by_slug(&slug, number, item_type, None)
            .await
    }

    async fn get_work_item_by_slug(
        &self,
        slug: &GitHubRepoSlug,
        number: u64,
        item_type: Option<&str>,
        cwd: Option<&Path>,
    ) -> Result<Value, String> {
        if number == 0 {
            return Ok(Value::Null);
        }
        if item_type != Some("issue") {
            let pr_args = vec![
                "pr".to_owned(),
                "view".to_owned(),
                number.to_string(),
                "--repo".to_owned(),
                slug.repo_flag_value(),
                "--json".to_owned(),
                "number,title,state,isDraft,url,labels,updatedAt,createdAt,author,assignees,headRefName,baseRefName,headRefOid,additions,deletions,changedFiles,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,isCrossRepository,maintainerCanModify".to_owned(),
            ];
            if let Ok(raw) = self.run_gh_json(&pr_args, cwd).await
                && raw.is_object()
            {
                return Ok(normalize_pr_work_item(&raw, slug));
            }
            if item_type == Some("pr") {
                return Ok(Value::Null);
            }
        }

        let issue_args = vec![
            "issue".to_owned(),
            "view".to_owned(),
            number.to_string(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
            "--json".to_owned(),
            "number,title,state,url,labels,updatedAt,createdAt,author,assignees,comments"
                .to_owned(),
        ];
        match self.run_gh_json(&issue_args, cwd).await {
            Ok(raw) if raw.is_object() => Ok(normalize_issue_work_item(&raw, slug)),
            Ok(_) | Err(_) => Ok(Value::Null),
        }
    }

    pub async fn get_work_item_details(
        &self,
        repo_path: Option<&str>,
        number: u64,
        item_type: Option<&str>,
        owner_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        if number == 0 {
            return Ok(Value::Null);
        }
        let slug = self.resolve_effective_slug(repo_path, owner_repo).await?;
        let cwd = repo_path.map(Path::new);

        if item_type != Some("issue") {
            let pr_args = vec![
                "pr".to_owned(),
                "view".to_owned(),
                number.to_string(),
                "--repo".to_owned(),
                slug.repo_flag_value(),
                "--json".to_owned(),
                "id,number,title,body,state,isDraft,url,labels,updatedAt,createdAt,author,assignees,headRefName,baseRefName,headRefOid,baseRefOid,additions,deletions,changedFiles,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,files,comments,reviews,isCrossRepository,maintainerCanModify".to_owned(),
            ];
            if let Ok(raw) = self.run_gh_json(&pr_args, cwd).await
                && raw.is_object()
            {
                let item = normalize_pr_work_item(&raw, &slug);
                let body = raw
                    .get("body")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let pull_request_id = raw.get("id").and_then(Value::as_str).map(ToOwned::to_owned);
                let head_sha = raw
                    .get("headRefOid")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let base_sha = raw
                    .get("baseRefOid")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);

                let checks = normalize_pr_checks_from_rollup(raw.get("statusCheckRollup"));
                let files = raw
                    .get("files")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .map(|f| {
                                let additions =
                                    f.get("additions").and_then(Value::as_u64).unwrap_or(0);
                                let deletions =
                                    f.get("deletions").and_then(Value::as_u64).unwrap_or(0);
                                let status = if additions > 0 && deletions == 0 {
                                    "added"
                                } else if deletions > 0 && additions == 0 {
                                    "removed"
                                } else {
                                    "modified"
                                };
                                json!({
                                    "path": f.get("path").and_then(Value::as_str).unwrap_or(""),
                                    "status": status,
                                    "additions": additions,
                                    "deletions": deletions,
                                    "isBinary": false
                                })
                            })
                            .collect::<Vec<Value>>()
                    })
                    .unwrap_or_default();

                let comments = self
                    .pr_comments(repo_path, number, Some(&slug))
                    .await
                    .ok()
                    .and_then(|v| v.as_array().cloned())
                    .unwrap_or_else(|| normalize_gh_view_comments(raw.get("comments")));

                return Ok(json!({
                    "item": item,
                    "body": body,
                    "comments": comments,
                    "headSha": head_sha,
                    "baseSha": base_sha,
                    "pullRequestId": pull_request_id,
                    "checks": checks,
                    "files": files
                }));
            }
            if item_type == Some("pr") {
                return Ok(Value::Null);
            }
        }

        let issue_args = vec![
            "issue".to_owned(),
            "view".to_owned(),
            number.to_string(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
            "--json".to_owned(),
            "number,title,body,state,url,labels,updatedAt,createdAt,author,assignees,comments"
                .to_owned(),
        ];
        match self.run_gh_json(&issue_args, cwd).await {
            Ok(raw) if raw.is_object() => {
                let item = normalize_issue_work_item(&raw, &slug);
                let body = raw
                    .get("body")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let comments = normalize_gh_view_comments(raw.get("comments"));
                let assignees: Vec<String> = raw
                    .get("assignees")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|u| u.get("login").and_then(Value::as_str))
                            .map(ToOwned::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                Ok(json!({
                    "item": item,
                    "body": body,
                    "comments": comments,
                    "assignees": assignees
                }))
            }
            Ok(_) | Err(_) => Ok(Value::Null),
        }
    }

    pub async fn create_issue(
        &self,
        repo_path: &str,
        title: &str,
        body: &str,
        labels: &[String],
        assignees: &[String],
    ) -> Result<Value, String> {
        let slug = self.resolve_effective_slug(Some(repo_path), None).await?;
        let trimmed_title = title.trim();
        if trimmed_title.is_empty() {
            return Ok(json!({
                "ok": false,
                "error": "Issue title is required."
            }));
        }
        let mut args = vec![
            "issue".to_owned(),
            "create".to_owned(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
            "--title".to_owned(),
            trimmed_title.to_owned(),
            "--body".to_owned(),
            body.to_owned(),
        ];
        for label in labels.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            args.push("--label".to_owned());
            args.push(label.to_owned());
        }
        for assignee in assignees.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            validate_login_token(assignee)?;
            args.push("--assignee".to_owned());
            args.push(assignee.to_owned());
        }

        let out = self.run_gh(&args, Some(Path::new(repo_path))).await?;
        if out.status_code != 0 {
            let msg =
                first_non_empty(&[&out.stderr, &out.stdout]).unwrap_or("Failed to create issue.");
            return Ok(json!({ "ok": false, "error": msg }));
        }
        let url = extract_first_url(&out.stdout).unwrap_or_default();
        let number = parse_number_from_github_url(&url).unwrap_or(0);
        Ok(json!({
            "ok": true,
            "number": number,
            "url": url
        }))
    }

    pub async fn update_issue(
        &self,
        repo_path: Option<&str>,
        number: u64,
        updates: &Value,
        owner_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        if number == 0 {
            return Ok(json!({ "ok": false, "error": "Invalid issue number." }));
        }
        let slug = self.resolve_effective_slug(repo_path, owner_repo).await?;
        let cwd = repo_path.map(Path::new);

        let mut edit_args = vec![
            "issue".to_owned(),
            "edit".to_owned(),
            number.to_string(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
        ];
        let mut has_edit = false;

        if let Some(title) = updates.get("title").and_then(Value::as_str) {
            edit_args.push("--title".to_owned());
            edit_args.push(title.to_owned());
            has_edit = true;
        }
        if let Some(body) = updates.get("body").and_then(Value::as_str) {
            edit_args.push("--body".to_owned());
            edit_args.push(body.to_owned());
            has_edit = true;
        }
        for key in [
            "addLabels",
            "removeLabels",
            "addAssignees",
            "removeAssignees",
        ] {
            if let Some(arr) = updates.get(key).and_then(Value::as_array) {
                let flag = match key {
                    "addLabels" => "--add-label",
                    "removeLabels" => "--remove-label",
                    "addAssignees" => "--add-assignee",
                    _ => "--remove-assignee",
                };
                for val in arr.iter().filter_map(Value::as_str) {
                    let clean = val.trim();
                    if !clean.is_empty() {
                        edit_args.push(flag.to_owned());
                        edit_args.push(clean.to_owned());
                        has_edit = true;
                    }
                }
            }
        }

        if has_edit {
            let out = self.run_gh(&edit_args, cwd).await?;
            if out.status_code != 0 {
                let msg = first_non_empty(&[&out.stderr, &out.stdout])
                    .unwrap_or("Failed to update issue.");
                return Ok(json!({ "ok": false, "error": msg }));
            }
        }

        if let Some(state) = updates.get("state").and_then(Value::as_str) {
            let mut state_args = vec![
                "issue".to_owned(),
                if state == "closed" {
                    "close".to_owned()
                } else {
                    "reopen".to_owned()
                },
                number.to_string(),
                "--repo".to_owned(),
                slug.repo_flag_value(),
            ];
            if state == "closed"
                && let Some(reason) = updates.get("stateReason").and_then(Value::as_str)
                && matches!(reason, "completed" | "not_planned" | "duplicate")
            {
                state_args.push("--reason".to_owned());
                state_args.push(reason.replace('_', " "));
            }
            let out = self.run_gh(&state_args, cwd).await?;
            if out.status_code != 0 {
                let msg = first_non_empty(&[&out.stderr, &out.stdout])
                    .unwrap_or("Failed to update issue state.");
                return Ok(json!({ "ok": false, "error": msg }));
            }
        }

        Ok(json!({ "ok": true }))
    }

    pub async fn add_issue_comment(
        &self,
        repo_path: Option<&str>,
        number: u64,
        body: &str,
        owner_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        if number == 0 || body.trim().is_empty() {
            return Ok(json!({
                "ok": false,
                "error": "Issue number and comment body are required."
            }));
        }
        let slug = self.resolve_effective_slug(repo_path, owner_repo).await?;
        let endpoint = format!(
            "repos/{}/{}/issues/{number}/comments",
            slug.owner, slug.repo
        );
        let mut args = vec![
            "api".to_owned(),
            endpoint,
            "-X".to_owned(),
            "POST".to_owned(),
            "-f".to_owned(),
            format!("body={body}"),
        ];
        self.apply_host_flag(&mut args, slug.host.as_deref())?;

        match self.run_gh_json(&args, repo_path.map(Path::new)).await {
            Ok(raw) => Ok(json!({
                "ok": true,
                "comment": normalize_rest_comment(&raw)
            })),
            Err(error) => Ok(json!({
                "ok": false,
                "error": error
            })),
        }
    }

    pub async fn add_pr_review_comment(
        &self,
        repo_path: Option<&str>,
        params: &AddPrReviewCommentParams,
    ) -> Result<Value, String> {
        if params.pr_number == 0 || params.body.trim().is_empty() || params.path.trim().is_empty() {
            return Ok(json!({
                "ok": false,
                "error": "PR number, file path, and comment body are required."
            }));
        }
        let slug = self
            .resolve_effective_slug(repo_path, params.pr_repo.as_ref())
            .await?;
        let endpoint = format!(
            "repos/{}/{}/pulls/{}/comments",
            slug.owner, slug.repo, params.pr_number
        );
        let mut args = vec![
            "api".to_owned(),
            endpoint,
            "-X".to_owned(),
            "POST".to_owned(),
            "-f".to_owned(),
            format!("body={}", params.body),
            "-f".to_owned(),
            format!("commit_id={}", params.commit_id.trim()),
            "-f".to_owned(),
            format!("path={}", params.path.trim()),
            "-F".to_owned(),
            format!("line={}", params.line),
            "-f".to_owned(),
            "side=RIGHT".to_owned(),
        ];
        if let Some(start) = params.start_line
            && start > 0
            && start < params.line
        {
            args.push("-F".to_owned());
            args.push(format!("start_line={start}"));
            args.push("-f".to_owned());
            args.push("start_side=RIGHT".to_owned());
        }
        self.apply_host_flag(&mut args, slug.host.as_deref())?;

        match self.run_gh_json(&args, repo_path.map(Path::new)).await {
            Ok(raw) => Ok(json!({
                "ok": true,
                "comment": normalize_rest_comment(&raw)
            })),
            Err(error) => Ok(json!({
                "ok": false,
                "error": error
            })),
        }
    }

    pub async fn add_pr_review_comment_reply(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        comment_id: u64,
        body: &str,
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        if pr_number == 0 || comment_id == 0 || body.trim().is_empty() {
            return Ok(json!({
                "ok": false,
                "error": "PR number, comment ID, and reply body are required."
            }));
        }
        let slug = self.resolve_effective_slug(repo_path, pr_repo).await?;
        let endpoint = format!(
            "repos/{}/{}/pulls/{pr_number}/comments/{comment_id}/replies",
            slug.owner, slug.repo
        );
        let mut args = vec![
            "api".to_owned(),
            endpoint,
            "-X".to_owned(),
            "POST".to_owned(),
            "-f".to_owned(),
            format!("body={body}"),
        ];
        self.apply_host_flag(&mut args, slug.host.as_deref())?;

        match self.run_gh_json(&args, repo_path.map(Path::new)).await {
            Ok(raw) => Ok(json!({
                "ok": true,
                "comment": normalize_rest_comment(&raw)
            })),
            Err(error) => Ok(json!({
                "ok": false,
                "error": error
            })),
        }
    }

    pub async fn pr_checks(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        if pr_number == 0 {
            return Ok(json!([]));
        }
        let slug = self.resolve_effective_slug(repo_path, pr_repo).await?;
        let args = vec![
            "pr".to_owned(),
            "checks".to_owned(),
            pr_number.to_string(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
            "--json".to_owned(),
            "name,state,bucket,link,startedAt,completedAt,workflow".to_owned(),
        ];
        let out = self.run_gh(&args, repo_path.map(Path::new)).await?;
        let trimmed = out.stdout.trim();
        if trimmed.is_empty() {
            return Ok(json!([]));
        }
        let raw: Value = serde_json::from_str(trimmed).unwrap_or(Value::Array(Vec::new()));
        let arr = raw.as_array().cloned().unwrap_or_default();
        let checks: Vec<Value> = arr.iter().map(normalize_gh_pr_check_entry).collect();
        Ok(Value::Array(checks))
    }

    pub async fn pr_check_details(
        &self,
        repo_path: Option<&str>,
        params: &PrCheckDetailsParams,
    ) -> Result<Value, String> {
        let slug = self
            .resolve_effective_slug(repo_path, params.pr_repo.as_ref())
            .await?;
        let cwd = repo_path.map(Path::new);

        if let Some(check_run_id) = params.check_run_id.filter(|id| *id > 0) {
            let endpoint = format!(
                "repos/{}/{}/check-runs/{check_run_id}",
                slug.owner, slug.repo
            );
            let mut args = vec!["api".to_owned(), endpoint];
            self.apply_host_flag(&mut args, slug.host.as_deref())?;
            let run = self.run_gh_json(&args, cwd).await?;

            let ann_endpoint = format!(
                "repos/{}/{}/check-runs/{check_run_id}/annotations",
                slug.owner, slug.repo
            );
            let mut ann_args = vec!["api".to_owned(), ann_endpoint];
            self.apply_host_flag(&mut ann_args, slug.host.as_deref())?;
            let annotations = self
                .run_gh_json(&ann_args, cwd)
                .await
                .ok()
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default()
                .into_iter()
                .map(|a| {
                    json!({
                        "path": a.get("path").and_then(Value::as_str),
                        "startLine": a.get("start_line").and_then(Value::as_u64),
                        "endLine": a.get("end_line").and_then(Value::as_u64),
                        "annotationLevel": a.get("annotation_level").and_then(Value::as_str),
                        "title": a.get("title").and_then(Value::as_str),
                        "message": a.get("message").and_then(Value::as_str).unwrap_or(""),
                        "rawDetails": a.get("raw_details").and_then(Value::as_str),
                    })
                })
                .collect::<Vec<Value>>();

            let output = run.get("output").unwrap_or(&Value::Null);
            return Ok(json!({
                "name": run.get("name").and_then(Value::as_str).or(params.check_name.as_deref()).unwrap_or("Check"),
                "status": run.get("status").and_then(Value::as_str),
                "conclusion": run.get("conclusion").and_then(Value::as_str),
                "url": run.get("html_url").and_then(Value::as_str).or(params.url.as_deref()),
                "detailsUrl": run.get("details_url").and_then(Value::as_str),
                "startedAt": run.get("started_at").and_then(Value::as_str),
                "completedAt": run.get("completed_at").and_then(Value::as_str),
                "title": output.get("title").and_then(Value::as_str),
                "summary": output.get("summary").and_then(Value::as_str),
                "text": output.get("text").and_then(Value::as_str),
                "annotations": annotations,
                "jobs": []
            }));
        }

        if let Some(workflow_run_id) = params.workflow_run_id.filter(|id| *id > 0) {
            let endpoint = format!(
                "repos/{}/{}/actions/runs/{workflow_run_id}/jobs",
                slug.owner, slug.repo
            );
            let mut args = vec!["api".to_owned(), endpoint];
            self.apply_host_flag(&mut args, slug.host.as_deref())?;
            let resp = self.run_gh_json(&args, cwd).await?;
            let jobs: Vec<Value> = resp
                .get("jobs")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|j| {
                    let steps: Vec<Value> = j
                        .get("steps")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default()
                        .into_iter()
                        .map(|s| {
                            json!({
                                "name": s.get("name").and_then(Value::as_str).unwrap_or(""),
                                "status": s.get("status").and_then(Value::as_str),
                                "conclusion": s.get("conclusion").and_then(Value::as_str),
                                "startedAt": s.get("started_at").and_then(Value::as_str),
                                "completedAt": s.get("completed_at").and_then(Value::as_str),
                            })
                        })
                        .collect();
                    json!({
                        "id": j.get("id").and_then(Value::as_u64),
                        "name": j.get("name").and_then(Value::as_str).unwrap_or(""),
                        "status": j.get("status").and_then(Value::as_str),
                        "conclusion": j.get("conclusion").and_then(Value::as_str),
                        "startedAt": j.get("started_at").and_then(Value::as_str),
                        "completedAt": j.get("completed_at").and_then(Value::as_str),
                        "url": j.get("html_url").and_then(Value::as_str),
                        "logTail": null,
                        "logState": "not_requested",
                        "steps": steps
                    })
                })
                .collect();

            return Ok(json!({
                "name": params.check_name.as_deref().unwrap_or("Workflow"),
                "status": jobs.first().and_then(|j| j.get("status")).cloned().unwrap_or(Value::Null),
                "conclusion": jobs.first().and_then(|j| j.get("conclusion")).cloned().unwrap_or(Value::Null),
                "url": params.url,
                "detailsUrl": params.url,
                "startedAt": jobs.first().and_then(|j| j.get("startedAt")).cloned().unwrap_or(Value::Null),
                "completedAt": jobs.first().and_then(|j| j.get("completedAt")).cloned().unwrap_or(Value::Null),
                "title": null,
                "summary": null,
                "text": null,
                "annotations": [],
                "jobs": jobs
            }));
        }

        Ok(Value::Null)
    }

    pub async fn rerun_pr_checks(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        failed_only: bool,
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        let slug = self.resolve_effective_slug(repo_path, pr_repo).await?;
        let cwd = repo_path.map(Path::new);
        let checks = self.pr_checks(repo_path, pr_number, Some(&slug)).await?;
        let mut run_ids: Vec<u64> = Vec::new();
        if let Some(arr) = checks.as_array() {
            for check in arr {
                let is_failed = matches!(
                    check.get("conclusion").and_then(Value::as_str),
                    Some("failure" | "cancelled" | "timed_out")
                );
                if failed_only && !is_failed {
                    continue;
                }
                if let Some(id) = check.get("workflowRunId").and_then(Value::as_u64)
                    && !run_ids.contains(&id)
                {
                    run_ids.push(id);
                }
            }
        }
        if run_ids.is_empty() {
            return Ok(json!({
                "ok": false,
                "error": "No matching GitHub Actions workflow runs found to rerun."
            }));
        }

        let mut rerun_count = 0usize;
        for run_id in run_ids {
            let mut args = vec![
                "run".to_owned(),
                "rerun".to_owned(),
                run_id.to_string(),
                "--repo".to_owned(),
                slug.repo_flag_value(),
            ];
            if failed_only {
                args.push("--failed".to_owned());
            }
            if let Ok(out) = self.run_gh(&args, cwd).await
                && out.status_code == 0
            {
                rerun_count += 1;
            }
        }

        if rerun_count == 0 {
            return Ok(json!({
                "ok": false,
                "error": "Failed to rerun workflow checks."
            }));
        }
        Ok(json!({ "ok": true, "count": rerun_count }))
    }

    pub async fn pr_comments(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        if pr_number == 0 {
            return Ok(json!([]));
        }
        let slug = self.resolve_effective_slug(repo_path, pr_repo).await?;
        let cwd = repo_path.map(Path::new);

        let issue_ep = format!(
            "repos/{}/{}/issues/{pr_number}/comments?per_page=100",
            slug.owner, slug.repo
        );
        let review_ep = format!(
            "repos/{}/{}/pulls/{pr_number}/comments?per_page=100",
            slug.owner, slug.repo
        );
        let mut issue_args = vec!["api".to_owned(), issue_ep];
        let mut review_args = vec!["api".to_owned(), review_ep];
        self.apply_host_flag(&mut issue_args, slug.host.as_deref())?;
        self.apply_host_flag(&mut review_args, slug.host.as_deref())?;

        let (issue_res, review_res) = tokio::join!(
            self.run_gh_json(&issue_args, cwd),
            self.run_gh_json(&review_args, cwd)
        );

        let mut comments: Vec<Value> = Vec::new();
        if let Ok(Value::Array(arr)) = issue_res {
            for c in arr {
                comments.push(normalize_rest_comment(&c));
            }
        }
        if let Ok(Value::Array(arr)) = review_res {
            for c in arr {
                comments.push(normalize_rest_comment(&c));
            }
        }
        comments.sort_by(|a, b| {
            let ca = a.get("createdAt").and_then(Value::as_str).unwrap_or("");
            let cb = b.get("createdAt").and_then(Value::as_str).unwrap_or("");
            ca.cmp(cb)
        });
        Ok(Value::Array(comments))
    }

    async fn fetch_file_at_ref(
        &self,
        slug: &GitHubRepoSlug,
        file_path: &str,
        git_ref: &str,
        cwd: Option<&Path>,
    ) -> (String, bool, bool) {
        if file_path.is_empty() || git_ref.is_empty() {
            return (String::new(), false, false);
        }
        let encoded_path = percent_encode_path(file_path);
        let encoded_ref = percent_encode_query(git_ref);
        let endpoint = format!(
            "repos/{}/{}/contents/{encoded_path}?ref={encoded_ref}",
            slug.owner, slug.repo
        );
        let mut args = vec!["api".to_owned(), endpoint];
        if self
            .apply_host_flag(&mut args, slug.host.as_deref())
            .is_err()
        {
            return (String::new(), false, false);
        }
        match self.run_gh_json(&args, cwd).await {
            Ok(v) => decode_github_content_object(&v),
            Err(_) => (String::new(), false, false),
        }
    }

    pub async fn pr_file_contents(
        &self,
        repo_path: Option<&str>,
        params: &PrFileContentsParams,
    ) -> Result<Value, String> {
        let slug = self
            .resolve_effective_slug(repo_path, params.pr_repo.as_ref())
            .await?;
        let cwd = repo_path.map(Path::new);

        let orig_path = params.old_path.as_deref().unwrap_or(&params.path);
        let need_orig = params.status != "added";
        let need_mod = params.status != "removed";

        let (orig, orig_bin, orig_large) = if need_orig {
            self.fetch_file_at_ref(&slug, orig_path, &params.base_sha, cwd)
                .await
        } else {
            (String::new(), false, false)
        };
        let (modified, mod_bin, mod_large) = if need_mod {
            self.fetch_file_at_ref(&slug, &params.path, &params.head_sha, cwd)
                .await
        } else {
            (String::new(), false, false)
        };

        Ok(json!({
            "original": orig,
            "modified": modified,
            "originalIsBinary": orig_bin,
            "modifiedIsBinary": mod_bin,
            "originalTooLarge": orig_large,
            "modifiedTooLarge": mod_large
        }))
    }

    pub async fn set_pr_comment_reaction(
        &self,
        subject_id: &str,
        content: &str,
        reacted: bool,
        host: Option<&str>,
    ) -> Result<bool, String> {
        let gql_content = match content.trim() {
            "+1" => "THUMBS_UP",
            "-1" => "THUMBS_DOWN",
            "laugh" => "LAUGH",
            "confused" => "CONFUSED",
            "heart" => "HEART",
            "hooray" => "HOORAY",
            "rocket" => "ROCKET",
            "eyes" => "EYES",
            other => return Err(format!("unsupported reaction content '{other}'")),
        };
        validate_node_id(subject_id)?;
        let query = if reacted {
            "mutation($subjectId: ID!, $content: ReactionContent!) { addReaction(input: {subjectId: $subjectId, content: $content}) { reaction { content } } }"
        } else {
            "mutation($subjectId: ID!, $content: ReactionContent!) { removeReaction(input: {subjectId: $subjectId, content: $content}) { reaction { content } } }"
        };
        self.run_gh_graphql(
            query,
            &[("subjectId", subject_id), ("content", gql_content)],
            &[],
            host,
        )
        .await?;
        Ok(true)
    }

    pub async fn resolve_review_thread(
        &self,
        thread_id: &str,
        resolve: bool,
        host: Option<&str>,
    ) -> Result<bool, String> {
        validate_node_id(thread_id)?;
        let query = if resolve {
            "mutation($threadId: ID!) { resolveReviewThread(input: {threadId: $threadId}) { thread { isResolved } } }"
        } else {
            "mutation($threadId: ID!) { unresolveReviewThread(input: {threadId: $threadId}) { thread { isResolved } } }"
        };
        self.run_gh_graphql(query, &[("threadId", thread_id)], &[], host)
            .await?;
        Ok(true)
    }

    pub async fn merge_pr(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        method: Option<&str>,
        expected_head_sha: Option<&str>,
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        let slug = self.resolve_effective_slug(repo_path, pr_repo).await?;
        let mut args = vec![
            "pr".to_owned(),
            "merge".to_owned(),
            pr_number.to_string(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
        ];
        match method.unwrap_or("merge") {
            "squash" => args.push("--squash".to_owned()),
            "rebase" => args.push("--rebase".to_owned()),
            _ => args.push("--merge".to_owned()),
        }
        if let Some(sha) = expected_head_sha.map(str::trim).filter(|s| !s.is_empty()) {
            validate_git_sha(sha)?;
            args.push("--match-head-commit".to_owned());
            args.push(sha.to_owned());
        }
        let out = self.run_gh(&args, repo_path.map(Path::new)).await?;
        if out.status_code != 0 {
            let msg = first_non_empty(&[&out.stderr, &out.stdout]).unwrap_or("Failed to merge PR.");
            return Ok(json!({ "ok": false, "error": msg }));
        }
        Ok(json!({ "ok": true }))
    }

    pub async fn mark_pr_ready_for_review(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        let slug = self.resolve_effective_slug(repo_path, pr_repo).await?;
        let args = vec![
            "pr".to_owned(),
            "ready".to_owned(),
            pr_number.to_string(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
        ];
        let out = self.run_gh(&args, repo_path.map(Path::new)).await?;
        if out.status_code != 0 {
            let msg = first_non_empty(&[&out.stderr, &out.stdout])
                .unwrap_or("Failed to mark PR ready for review.");
            return Ok(json!({ "ok": false, "error": msg }));
        }
        Ok(json!({ "ok": true }))
    }

    pub async fn update_pr_state(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        state: &str,
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        let slug = self.resolve_effective_slug(repo_path, pr_repo).await?;
        let sub = match state.trim() {
            "closed" => "close",
            "open" => "reopen",
            other => {
                return Ok(json!({
                    "ok": false,
                    "error": format!("Unsupported PR state '{other}'.")
                }));
            }
        };
        let args = vec![
            "pr".to_owned(),
            sub.to_owned(),
            pr_number.to_string(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
        ];
        let out = self.run_gh(&args, repo_path.map(Path::new)).await?;
        if out.status_code != 0 {
            let msg = first_non_empty(&[&out.stderr, &out.stdout])
                .unwrap_or("Failed to update PR state.");
            return Ok(json!({ "ok": false, "error": msg }));
        }
        Ok(json!({ "ok": true }))
    }

    pub async fn update_pr_title(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        title: &str,
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<bool, String> {
        let slug = self.resolve_effective_slug(repo_path, pr_repo).await?;
        let args = vec![
            "pr".to_owned(),
            "edit".to_owned(),
            pr_number.to_string(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
            "--title".to_owned(),
            title.to_owned(),
        ];
        let out = self.run_gh(&args, repo_path.map(Path::new)).await?;
        Ok(out.status_code == 0)
    }

    pub async fn set_pr_auto_merge(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        enabled: bool,
        method: Option<&str>,
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        let slug = self.resolve_effective_slug(repo_path, pr_repo).await?;
        let mut args = vec![
            "pr".to_owned(),
            "merge".to_owned(),
            pr_number.to_string(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
        ];
        if enabled {
            args.push("--auto".to_owned());
            match method.unwrap_or("squash") {
                "merge" => args.push("--merge".to_owned()),
                "rebase" => args.push("--rebase".to_owned()),
                _ => args.push("--squash".to_owned()),
            }
        } else {
            args.push("--disable-auto".to_owned());
        }
        let out = self.run_gh(&args, repo_path.map(Path::new)).await?;
        if out.status_code != 0 {
            let msg = first_non_empty(&[&out.stderr, &out.stdout])
                .unwrap_or("Failed to update auto-merge setting.");
            return Ok(json!({ "ok": false, "error": msg }));
        }
        Ok(json!({ "ok": true }))
    }

    pub async fn set_pr_file_viewed(
        &self,
        pull_request_id: &str,
        path: &str,
        viewed: bool,
        host: Option<&str>,
    ) -> Result<bool, String> {
        validate_node_id(pull_request_id)?;
        if path.trim().is_empty() || path.contains('\0') {
            return Err("file path is required".to_owned());
        }
        let query = if viewed {
            "mutation($pullRequestId: ID!, $path: String!) { markFileAsViewed(input: {pullRequestId: $pullRequestId, path: $path}) { clientMutationId } }"
        } else {
            "mutation($pullRequestId: ID!, $path: String!) { unmarkFileAsViewed(input: {pullRequestId: $pullRequestId, path: $path}) { clientMutationId } }"
        };
        self.run_gh_graphql(
            query,
            &[("pullRequestId", pull_request_id), ("path", path)],
            &[],
            host,
        )
        .await?;
        Ok(true)
    }

    pub async fn request_pr_reviewers(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        reviewers: &[String],
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        self.edit_pr_reviewers(repo_path, pr_number, reviewers, true, pr_repo)
            .await
    }

    pub async fn remove_pr_reviewers(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        reviewers: &[String],
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        self.edit_pr_reviewers(repo_path, pr_number, reviewers, false, pr_repo)
            .await
    }

    async fn edit_pr_reviewers(
        &self,
        repo_path: Option<&str>,
        pr_number: u64,
        reviewers: &[String],
        add: bool,
        pr_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        let slug = self.resolve_effective_slug(repo_path, pr_repo).await?;
        let cleaned: Vec<String> = reviewers
            .iter()
            .map(|r| r.trim().to_owned())
            .filter(|r| !r.is_empty())
            .collect();
        if cleaned.is_empty() {
            return Ok(json!({ "ok": true }));
        }
        for r in &cleaned {
            validate_login_token(r)?;
        }
        let mut args = vec![
            "pr".to_owned(),
            "edit".to_owned(),
            pr_number.to_string(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
        ];
        let flag = if add {
            "--add-reviewer"
        } else {
            "--remove-reviewer"
        };
        for r in cleaned {
            args.push(flag.to_owned());
            args.push(r);
        }
        let out = self.run_gh(&args, repo_path.map(Path::new)).await?;
        if out.status_code != 0 {
            let msg = first_non_empty(&[&out.stderr, &out.stdout])
                .unwrap_or("Failed to update PR reviewers.");
            return Ok(json!({ "ok": false, "error": msg }));
        }
        Ok(json!({ "ok": true }))
    }

    pub async fn list_labels(
        &self,
        repo_path: Option<&str>,
        owner_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        let slug = self.resolve_effective_slug(repo_path, owner_repo).await?;
        let args = vec![
            "label".to_owned(),
            "list".to_owned(),
            "--repo".to_owned(),
            slug.repo_flag_value(),
            "--limit".to_owned(),
            "200".to_owned(),
            "--json".to_owned(),
            "name".to_owned(),
        ];
        let raw = self.run_gh_json(&args, repo_path.map(Path::new)).await?;
        let labels: Vec<Value> = raw
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item.get("name").and_then(Value::as_str))
                    .map(|n| Value::String(n.to_owned()))
                    .collect()
            })
            .unwrap_or_default();
        Ok(Value::Array(labels))
    }

    pub async fn list_assignable_users(
        &self,
        repo_path: Option<&str>,
        owner_repo: Option<&GitHubRepoSlug>,
    ) -> Result<Value, String> {
        let slug = self.resolve_effective_slug(repo_path, owner_repo).await?;
        let endpoint = format!("repos/{}/{}/assignees?per_page=100", slug.owner, slug.repo);
        let mut args = vec!["api".to_owned(), endpoint];
        self.apply_host_flag(&mut args, slug.host.as_deref())?;
        let raw = self.run_gh_json(&args, repo_path.map(Path::new)).await?;
        let users: Vec<Value> = raw
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|u| {
                        let login = u.get("login").and_then(Value::as_str)?;
                        Some(json!({
                            "login": login,
                            "name": u.get("name").and_then(Value::as_str),
                            "avatarUrl": u.get("avatar_url").and_then(Value::as_str).unwrap_or("")
                        }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(Value::Array(users))
    }

    pub async fn list_bindable_accounts(&self, repo_path: Option<&str>) -> Result<Value, String> {
        let host = match repo_path {
            Some(path) if !path.trim().is_empty() => resolve_repo_slug(path)
                .await
                .ok()
                .flatten()
                .and_then(|s| s.host),
            _ => None,
        };
        let diag = self.diagnose_auth(host.as_deref()).await?;
        let gh_available = diag
            .get("ghAvailable")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let capability = if gh_available {
            self.probe_multi_account_capability().await
        } else {
            "unknown"
        };
        let accounts = diag
            .get("accounts")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        Ok(json!({
            "capability": capability,
            "accounts": accounts
        }))
    }

    async fn probe_multi_account_capability(&self) -> &'static str {
        let args = vec!["--version".to_owned()];
        let Ok(out) = self.run_gh(&args, None).await else {
            return "unknown";
        };
        if out.status_code != 0 {
            return "unknown";
        }
        parse_gh_version_supports_multi_account(&out.stdout)
    }

    pub async fn validate_account_binding(
        &self,
        repo_path: Option<&str>,
        host: &str,
        user: &str,
    ) -> Result<Value, String> {
        let clean_host = host.trim().to_ascii_lowercase();
        let clean_user = user.trim();
        if clean_host.is_empty() || clean_user.is_empty() || validate_hostname(&clean_host).is_err()
        {
            return Ok(json!({
                "ok": false,
                "error": "invalid_binding",
                "message": "Both host and user are required for a GitHub account binding."
            }));
        }
        let inv = self.list_bindable_accounts(repo_path).await?;
        let capability = inv
            .get("capability")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        if capability == "unsupported" {
            return Ok(json!({
                "ok": false,
                "error": "gh_multi_account_unsupported",
                "message": "Installed gh CLI does not support multi-account token switching (requires gh >= 2.40)."
            }));
        }
        let accounts = inv
            .get("accounts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let matched = accounts.iter().find(|a| {
            a.get("host")
                .and_then(Value::as_str)
                .is_some_and(|h| h.eq_ignore_ascii_case(&clean_host))
                && a.get("user")
                    .and_then(Value::as_str)
                    .is_some_and(|u| u == clean_user)
        });
        let Some(acc) = matched else {
            return Ok(json!({
                "ok": false,
                "error": "gh_bound_account_unavailable",
                "message": format!("Account '{clean_user}' on '{clean_host}' is not logged in to gh.")
            }));
        };
        if acc.get("source").and_then(Value::as_str) != Some("keyring") {
            return Ok(json!({
                "ok": false,
                "error": "gh_bound_account_not_keyring",
                "message": "Environment-token accounts cannot be bound per repository; sign in via gh auth login."
            }));
        }
        Ok(json!({
            "ok": true,
            "binding": {
                "host": clean_host,
                "user": clean_user
            }
        }))
    }

    pub async fn project_list_accessible(&self, host: Option<&str>) -> Result<Value, String> {
        let query = r#"
query {
  viewer {
    login
    projectsV2(first: 50) {
      nodes { id number title url }
    }
    organizations(first: 25) {
      nodes {
        login
        projectsV2(first: 25) {
          nodes { id number title url }
        }
      }
    }
  }
}
"#;
        match self.run_gh_graphql(query, &[], &[], host).await {
            Ok(resp) => {
                let viewer = resp
                    .get("data")
                    .and_then(|d| d.get("viewer"))
                    .unwrap_or(&Value::Null);
                let viewer_login = viewer
                    .get("login")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let mut projects = Vec::new();

                if let Some(nodes) = viewer
                    .get("projectsV2")
                    .and_then(|p| p.get("nodes"))
                    .and_then(Value::as_array)
                {
                    for node in nodes {
                        if let Some(id) = node.get("id").and_then(Value::as_str) {
                            projects.push(json!({
                                "id": id,
                                "host": host,
                                "owner": viewer_login,
                                "ownerType": "user",
                                "number": node.get("number").and_then(Value::as_u64).unwrap_or(0),
                                "title": node.get("title").and_then(Value::as_str).unwrap_or(""),
                                "url": node.get("url").and_then(Value::as_str).unwrap_or(""),
                                "source": "viewer"
                            }));
                        }
                    }
                }

                if let Some(orgs) = viewer
                    .get("organizations")
                    .and_then(|o| o.get("nodes"))
                    .and_then(Value::as_array)
                {
                    for org in orgs {
                        let org_login = org.get("login").and_then(Value::as_str).unwrap_or("");
                        if let Some(nodes) = org
                            .get("projectsV2")
                            .and_then(|p| p.get("nodes"))
                            .and_then(Value::as_array)
                        {
                            for node in nodes {
                                if let Some(id) = node.get("id").and_then(Value::as_str) {
                                    projects.push(json!({
                                        "id": id,
                                        "host": host,
                                        "owner": org_login,
                                        "ownerType": "organization",
                                        "number": node.get("number").and_then(Value::as_u64).unwrap_or(0),
                                        "title": node.get("title").and_then(Value::as_str).unwrap_or(""),
                                        "url": node.get("url").and_then(Value::as_str).unwrap_or(""),
                                        "source": format!("org:{org_login}")
                                    }));
                                }
                            }
                        }
                    }
                }

                Ok(json!({
                    "ok": true,
                    "projects": projects
                }))
            }
            Err(e) => Ok(json!({
                "ok": false,
                "error": classify_project_error(&e, host)
            })),
        }
    }

    pub async fn project_resolve_ref(
        &self,
        input: &str,
        host: Option<&str>,
    ) -> Result<Value, String> {
        let Some(parsed) = parse_project_ref_input(input) else {
            return Ok(json!({
                "ok": false,
                "error": {
                    "type": "validation_error",
                    "reason": "input_unparseable",
                    "message": "Enter a GitHub Project URL or owner/number reference."
                }
            }));
        };
        let eff_host = parsed.host.as_deref().or(host);
        let candidates: &[&str] = match parsed.owner_type_hint {
            Some("organization") => &["organization", "user"],
            Some("user") => &["user", "organization"],
            _ => &["organization", "user"],
        };
        let mut last_err = "Project not found.".to_owned();
        for owner_type in candidates {
            let query = if *owner_type == "organization" {
                "query($owner: String!, $number: Int!) { organization(login: $owner) { projectV2(number: $number) { id number title url } } }"
            } else {
                "query($owner: String!, $number: Int!) { user(login: $owner) { projectV2(number: $number) { id number title url } } }"
            };
            match self
                .run_gh_graphql(
                    query,
                    &[("owner", &parsed.owner)],
                    &[("number", parsed.number.to_string())],
                    eff_host,
                )
                .await
            {
                Ok(resp) => {
                    let project = resp
                        .get("data")
                        .and_then(|d| d.get(*owner_type))
                        .and_then(|o| o.get("projectV2"));
                    if let Some(p) = project.filter(|v| v.is_object()) {
                        let mut out = json!({
                            "ok": true,
                            "owner": parsed.owner,
                            "ownerType": owner_type,
                            "number": p.get("number").and_then(Value::as_u64).unwrap_or(parsed.number),
                            "title": p.get("title").and_then(Value::as_str).unwrap_or(""),
                        });
                        if let Some(h) = eff_host.filter(|s| !s.is_empty())
                            && let Some(obj) = out.as_object_mut()
                        {
                            obj.insert("host".to_owned(), Value::String(h.to_owned()));
                        }
                        if let Some(vn) = parsed.view_number
                            && let Some(obj) = out.as_object_mut()
                        {
                            obj.insert("viewNumber".to_owned(), json!(vn));
                        }
                        return Ok(out);
                    }
                }
                Err(e) => {
                    last_err = e;
                }
            }
        }
        Ok(json!({
            "ok": false,
            "error": classify_project_error(&last_err, eff_host)
        }))
    }

    pub async fn project_list_views(
        &self,
        owner: &str,
        owner_type: &str,
        project_number: u64,
        host: Option<&str>,
    ) -> Result<Value, String> {
        let root_field = if owner_type == "user" {
            "user"
        } else {
            "organization"
        };
        let query = format!(
            "query($owner: String!, $number: Int!) {{ {root_field}(login: $owner) {{ projectV2(number: $number) {{ views(first: 50) {{ nodes {{ id number name layout }} }} }} }} }}"
        );
        match self
            .run_gh_graphql(
                &query,
                &[("owner", owner)],
                &[("number", project_number.to_string())],
                host,
            )
            .await
        {
            Ok(resp) => {
                let nodes = resp
                    .get("data")
                    .and_then(|d| d.get(root_field))
                    .and_then(|o| o.get("projectV2"))
                    .and_then(|p| p.get("views"))
                    .and_then(|v| v.get("nodes"))
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let views: Vec<Value> = nodes
                    .into_iter()
                    .filter_map(|v| {
                        let layout = v.get("layout").and_then(Value::as_str)?;
                        if !matches!(layout, "TABLE_LAYOUT" | "BOARD_LAYOUT" | "ROADMAP_LAYOUT") {
                            return None;
                        }
                        Some(json!({
                            "id": v.get("id").and_then(Value::as_str).unwrap_or(""),
                            "number": v.get("number").and_then(Value::as_u64).unwrap_or(0),
                            "name": v.get("name").and_then(Value::as_str).unwrap_or(""),
                            "layout": layout
                        }))
                    })
                    .collect();
                Ok(json!({
                    "ok": true,
                    "views": views
                }))
            }
            Err(e) => Ok(json!({
                "ok": false,
                "error": classify_project_error(&e, host)
            })),
        }
    }

    pub async fn project_view_table(
        &self,
        params: &ProjectViewTableParams,
    ) -> Result<Value, String> {
        let root_field = if params.owner_type == "user" {
            "user"
        } else {
            "organization"
        };
        let query = format!(
            r#"
query($owner: String!, $number: Int!) {{
  {root_field}(login: $owner) {{
    projectV2(number: $number) {{
      id
      number
      title
      url
      fields(first: 50) {{
        nodes {{
          ... on ProjectV2Field {{ id name dataType }}
          ... on ProjectV2SingleSelectField {{ id name dataType options {{ id name color }} }}
          ... on ProjectV2IterationField {{
            id name dataType
            configuration {{
              iterations {{ id title startDate duration }}
              completedIterations {{ id title startDate duration }}
            }}
          }}
        }}
      }}
      views(first: 30) {{
        nodes {{ id number name layout filter }}
      }}
      items(first: 100) {{
        totalCount
        nodes {{
          id
          type
          updatedAt
          content {{
            ... on Issue {{
              number title body url state stateReason
              repository {{ nameWithOwner }}
              assignees(first: 10) {{ nodes {{ login name avatarUrl }} }}
              labels(first: 20) {{ nodes {{ name color }} }}
            }}
            ... on PullRequest {{
              number title body url state isDraft
              repository {{ nameWithOwner }}
              assignees(first: 10) {{ nodes {{ login name avatarUrl }} }}
              labels(first: 20) {{ nodes {{ name color }} }}
            }}
            ... on DraftIssue {{
              title body
              assignees(first: 10) {{ nodes {{ login name avatarUrl }} }}
            }}
          }}
          fieldValues(first: 30) {{
            nodes {{
              __typename
              ... on ProjectV2ItemFieldSingleSelectValue {{
                optionId name color
                field {{ ... on ProjectV2FieldCommon {{ id }} }}
              }}
              ... on ProjectV2ItemFieldIterationValue {{
                iterationId title startDate duration
                field {{ ... on ProjectV2FieldCommon {{ id name }} }}
              }}
              ... on ProjectV2ItemFieldTextValue {{
                text
                field {{ ... on ProjectV2FieldCommon {{ id }} }}
              }}
              ... on ProjectV2ItemFieldNumberValue {{
                number
                field {{ ... on ProjectV2FieldCommon {{ id }} }}
              }}
              ... on ProjectV2ItemFieldDateValue {{
                date
                field {{ ... on ProjectV2FieldCommon {{ id name }} }}
              }}
            }}
          }}
        }}
      }}
    }}
  }}
}}
"#
        );

        let resp = match self
            .run_gh_graphql(
                &query,
                &[("owner", &params.owner)],
                &[("number", params.project_number.to_string())],
                params.host.as_deref(),
            )
            .await
        {
            Ok(v) => v,
            Err(e) => {
                return Ok(json!({
                    "ok": false,
                    "error": classify_project_error(&e, params.host.as_deref())
                }));
            }
        };

        let Some(proj) = resp
            .get("data")
            .and_then(|d| d.get(root_field))
            .and_then(|o| o.get("projectV2"))
            .filter(|v| v.is_object())
        else {
            return Ok(json!({
                "ok": false,
                "error": {
                    "type": "not_found",
                    "reason": "project_not_found",
                    "message": "GitHub Project not found."
                }
            }));
        };

        let fields = normalize_project_fields(proj.get("fields").and_then(|f| f.get("nodes")));
        let views = proj
            .get("views")
            .and_then(|v| v.get("nodes"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let chosen_view = select_project_view(
            &views,
            params.view_id.as_deref(),
            params.view_number,
            params.view_name.as_deref(),
        );
        let selected_view = json!({
            "id": chosen_view.as_ref().and_then(|v| v.get("id")).and_then(Value::as_str).unwrap_or("default"),
            "number": chosen_view.as_ref().and_then(|v| v.get("number")).and_then(Value::as_u64).unwrap_or(1),
            "name": chosen_view.as_ref().and_then(|v| v.get("name")).and_then(Value::as_str).unwrap_or("View 1"),
            "layout": chosen_view.as_ref().and_then(|v| v.get("layout")).and_then(Value::as_str).unwrap_or("TABLE_LAYOUT"),
            "filter": params.query_override.as_deref()
                .or_else(|| chosen_view.as_ref().and_then(|v| v.get("filter")).and_then(Value::as_str))
                .unwrap_or(""),
            "fields": fields,
            "groupByFields": [],
            "sortByFields": []
        });

        let items_obj = proj.get("items").unwrap_or(&Value::Null);
        let total_count = items_obj
            .get("totalCount")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let rows: Vec<Value> = items_obj
            .get("nodes")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .enumerate()
                    .map(|(idx, node)| normalize_project_row(node, idx))
                    .collect()
            })
            .unwrap_or_default();

        Ok(json!({
            "ok": true,
            "data": {
                "project": {
                    "id": proj.get("id").and_then(Value::as_str).unwrap_or(""),
                    "host": params.host,
                    "owner": params.owner,
                    "ownerType": params.owner_type,
                    "number": proj.get("number").and_then(Value::as_u64).unwrap_or(params.project_number),
                    "title": proj.get("title").and_then(Value::as_str).unwrap_or(""),
                    "url": proj.get("url").and_then(Value::as_str).unwrap_or("")
                },
                "selectedView": selected_view,
                "rows": rows,
                "totalCount": total_count,
                "parentFieldDropped": true
            }
        }))
    }

    pub async fn project_update_item_field(
        &self,
        project_id: &str,
        item_id: &str,
        field_id: &str,
        value: &Value,
        host: Option<&str>,
    ) -> Result<Value, String> {
        if project_id.trim().is_empty() || item_id.trim().is_empty() || field_id.trim().is_empty() {
            return Ok(json!({
                "ok": false,
                "error": {
                    "type": "validation_error",
                    "reason": "missing_ids",
                    "message": "projectId, itemId, and fieldId are required."
                }
            }));
        }
        validate_node_id(project_id)?;
        validate_node_id(item_id)?;
        validate_node_id(field_id)?;

        let kind = value.get("kind").and_then(Value::as_str).unwrap_or("");
        type ProjectFieldMutation<'a> = (&'a str, Vec<(&'a str, &'a str)>, Vec<(&'a str, String)>);
        let (query, extra_str, extra_typed): ProjectFieldMutation<'_> = match kind {
            "single-select" => {
                let option_id = value.get("optionId").and_then(Value::as_str).unwrap_or("");
                (
                    "mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $val: String!) { updateProjectV2ItemFieldValue(input: {projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: {singleSelectOptionId: $val}}) { projectV2Item { id } } }",
                    vec![("val", option_id)],
                    vec![],
                )
            }
            "iteration" => {
                let iter_id = value
                    .get("iterationId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                (
                    "mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $val: String!) { updateProjectV2ItemFieldValue(input: {projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: {iterationId: $val}}) { projectV2Item { id } } }",
                    vec![("val", iter_id)],
                    vec![],
                )
            }
            "text" => {
                let text = value.get("text").and_then(Value::as_str).unwrap_or("");
                (
                    "mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $val: String!) { updateProjectV2ItemFieldValue(input: {projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: {text: $val}}) { projectV2Item { id } } }",
                    vec![("val", text)],
                    vec![],
                )
            }
            "date" => {
                let date = value.get("date").and_then(Value::as_str).unwrap_or("");
                (
                    "mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $val: Date!) { updateProjectV2ItemFieldValue(input: {projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: {date: $val}}) { projectV2Item { id } } }",
                    vec![("val", date)],
                    vec![],
                )
            }
            "number" => {
                let num = value.get("number").and_then(Value::as_f64).unwrap_or(0.0);
                (
                    "mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $val: Float!) { updateProjectV2ItemFieldValue(input: {projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: {number: $val}}) { projectV2Item { id } } }",
                    vec![],
                    vec![("val", num.to_string())],
                )
            }
            _ => {
                return Ok(json!({
                    "ok": false,
                    "error": {
                        "type": "validation_error",
                        "reason": "request_invalid",
                        "message": format!("Unsupported project field kind '{kind}'.")
                    }
                }));
            }
        };

        let mut str_fields = vec![
            ("projectId", project_id),
            ("itemId", item_id),
            ("fieldId", field_id),
        ];
        str_fields.extend(extra_str);

        match self
            .run_gh_graphql(query, &str_fields, &extra_typed, host)
            .await
        {
            Ok(_) => Ok(json!({ "ok": true })),
            Err(e) => Ok(json!({
                "ok": false,
                "error": classify_project_error(&e, host)
            })),
        }
    }

    pub async fn project_clear_item_field(
        &self,
        project_id: &str,
        item_id: &str,
        field_id: &str,
        host: Option<&str>,
    ) -> Result<Value, String> {
        validate_node_id(project_id)?;
        validate_node_id(item_id)?;
        validate_node_id(field_id)?;
        let query = "mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!) { clearProjectV2ItemFieldValue(input: {projectId: $projectId, itemId: $itemId, fieldId: $fieldId}) { projectV2Item { id } } }";
        match self
            .run_gh_graphql(
                query,
                &[
                    ("projectId", project_id),
                    ("itemId", item_id),
                    ("fieldId", field_id),
                ],
                &[],
                host,
            )
            .await
        {
            Ok(_) => Ok(json!({ "ok": true })),
            Err(e) => Ok(json!({
                "ok": false,
                "error": classify_project_error(&e, host)
            })),
        }
    }

    pub async fn project_update_pull_request_by_slug(
        &self,
        slug: &GitHubRepoSlug,
        number: u64,
        updates: &Value,
    ) -> Result<Value, String> {
        validate_slug(slug)?;
        if let Some(title) = updates.get("title").and_then(Value::as_str) {
            let args = vec![
                "pr".to_owned(),
                "edit".to_owned(),
                number.to_string(),
                "--repo".to_owned(),
                slug.repo_flag_value(),
                "--title".to_owned(),
                title.to_owned(),
            ];
            if let Err(e) = self.run_gh_checked(&args, None).await {
                return Ok(json!({
                    "ok": false,
                    "error": classify_project_error(&e, slug.host.as_deref())
                }));
            }
        }
        if let Some(body) = updates.get("body").and_then(Value::as_str) {
            let args = vec![
                "pr".to_owned(),
                "edit".to_owned(),
                number.to_string(),
                "--repo".to_owned(),
                slug.repo_flag_value(),
                "--body".to_owned(),
                body.to_owned(),
            ];
            if let Err(e) = self.run_gh_checked(&args, None).await {
                return Ok(json!({
                    "ok": false,
                    "error": classify_project_error(&e, slug.host.as_deref())
                }));
            }
        }
        if let Some(state) = updates.get("state").and_then(Value::as_str) {
            let res = self
                .update_pr_state(None, number, state, Some(slug))
                .await?;
            if res.get("ok").and_then(Value::as_bool) != Some(true) {
                let err_msg = res
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Failed to update PR state.");
                return Ok(json!({
                    "ok": false,
                    "error": classify_project_error(err_msg, slug.host.as_deref())
                }));
            }
        }
        Ok(json!({ "ok": true }))
    }

    pub async fn project_update_issue_comment_by_slug(
        &self,
        slug: &GitHubRepoSlug,
        comment_id: u64,
        body: &str,
    ) -> Result<Value, String> {
        validate_slug(slug)?;
        let endpoint = format!(
            "repos/{}/{}/issues/comments/{comment_id}",
            slug.owner, slug.repo
        );
        let mut args = vec![
            "api".to_owned(),
            endpoint,
            "-X".to_owned(),
            "PATCH".to_owned(),
            "-f".to_owned(),
            format!("body={body}"),
        ];
        self.apply_host_flag(&mut args, slug.host.as_deref())?;
        match self.run_gh_checked(&args, None).await {
            Ok(_) => Ok(json!({ "ok": true })),
            Err(e) => Ok(json!({
                "ok": false,
                "error": classify_project_error(&e, slug.host.as_deref())
            })),
        }
    }

    pub async fn project_delete_issue_comment_by_slug(
        &self,
        slug: &GitHubRepoSlug,
        comment_id: u64,
    ) -> Result<Value, String> {
        validate_slug(slug)?;
        let endpoint = format!(
            "repos/{}/{}/issues/comments/{comment_id}",
            slug.owner, slug.repo
        );
        let mut args = vec![
            "api".to_owned(),
            endpoint,
            "-X".to_owned(),
            "DELETE".to_owned(),
        ];
        self.apply_host_flag(&mut args, slug.host.as_deref())?;
        match self.run_gh_checked(&args, None).await {
            Ok(_) => Ok(json!({ "ok": true })),
            Err(e) => Ok(json!({
                "ok": false,
                "error": classify_project_error(&e, slug.host.as_deref())
            })),
        }
    }

    pub async fn project_list_issue_types_by_slug(
        &self,
        slug: &GitHubRepoSlug,
    ) -> Result<Value, String> {
        validate_slug(slug)?;
        let query = "query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { issueTypes(first: 50) { nodes { id name color description } } } }";
        match self
            .run_gh_graphql(
                query,
                &[("owner", &slug.owner), ("repo", &slug.repo)],
                &[],
                slug.host.as_deref(),
            )
            .await
        {
            Ok(resp) => {
                let types: Vec<Value> = resp
                    .get("data")
                    .and_then(|d| d.get("repository"))
                    .and_then(|r| r.get("issueTypes"))
                    .and_then(|t| t.get("nodes"))
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|t| {
                        json!({
                            "id": t.get("id").and_then(Value::as_str).unwrap_or(""),
                            "name": t.get("name").and_then(Value::as_str).unwrap_or(""),
                            "color": t.get("color").and_then(Value::as_str),
                            "description": t.get("description").and_then(Value::as_str),
                        })
                    })
                    .collect();
                Ok(json!({ "ok": true, "types": types }))
            }
            Err(e) => Ok(json!({
                "ok": false,
                "error": classify_project_error(&e, slug.host.as_deref())
            })),
        }
    }

    pub async fn project_update_issue_type_by_slug(
        &self,
        slug: &GitHubRepoSlug,
        number: u64,
        issue_type_id: Option<&str>,
    ) -> Result<Value, String> {
        validate_slug(slug)?;
        let id_query = "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { id } } }";
        let id_resp = match self
            .run_gh_graphql(
                id_query,
                &[("owner", &slug.owner), ("repo", &slug.repo)],
                &[("number", number.to_string())],
                slug.host.as_deref(),
            )
            .await
        {
            Ok(v) => v,
            Err(e) => {
                return Ok(json!({
                    "ok": false,
                    "error": classify_project_error(&e, slug.host.as_deref())
                }));
            }
        };
        let Some(issue_id) = id_resp
            .get("data")
            .and_then(|d| d.get("repository"))
            .and_then(|r| r.get("issue"))
            .and_then(|i| i.get("id"))
            .and_then(Value::as_str)
        else {
            return Ok(json!({
                "ok": false,
                "error": {
                    "type": "not_found",
                    "reason": "issue_not_found",
                    "message": "Issue not found."
                }
            }));
        };

        let mutation = if issue_type_id.is_some() {
            "mutation($issueId: ID!, $issueTypeId: ID) { updateIssueIssueType(input: {issueId: $issueId, issueTypeId: $issueTypeId}) { issue { id } } }"
        } else {
            "mutation($issueId: ID!) { updateIssueIssueType(input: {issueId: $issueId, issueTypeId: null}) { issue { id } } }"
        };
        let mut fields = vec![("issueId", issue_id)];
        if let Some(tid) = issue_type_id {
            validate_node_id(tid)?;
            fields.push(("issueTypeId", tid));
        }
        match self
            .run_gh_graphql(mutation, &fields, &[], slug.host.as_deref())
            .await
        {
            Ok(_) => Ok(json!({ "ok": true })),
            Err(e) => Ok(json!({
                "ok": false,
                "error": classify_project_error(&e, slug.host.as_deref())
            })),
        }
    }
}

/// Dispatches all `github.cli.*` RPC methods using a default `GithubCliClient`.
pub async fn dispatch_github_rpc(method: &str, params: Value) -> Option<Result<Value, String>> {
    let client = GithubCliClient::new();
    dispatch_github_rpc_with_client(&client, method, params).await
}

/// Dispatches all `github.cli.*` RPC methods using a caller-supplied `GithubCliClient`
/// (for example hydrated from Harpia's CLI Vault / Scoped Secret store).
pub async fn dispatch_github_rpc_with_client(
    client: &GithubCliClient,
    method: &str,
    params: Value,
) -> Option<Result<Value, String>> {
    if !method.starts_with("github.cli.") {
        return None;
    }

    let repo_path_opt = extract_repo_path(&params);
    let repo_path = repo_path_opt.as_deref().unwrap_or("");
    let explicit_repo =
        extract_slug_field(&params, "ownerRepo").or_else(|| extract_slug_field(&params, "prRepo"));

    let res = match method {
        "github.cli.viewer" => client.viewer().await,
        "github.cli.diagnoseAuth" => {
            client
                .diagnose_auth(params.get("host").and_then(Value::as_str))
                .await
        }
        "github.cli.rateLimit" => client.rate_limit().await,
        "github.cli.repoSlug" => client.repo_slug(repo_path).await,
        "github.cli.repoUpstream" => client.repo_upstream(repo_path).await,
        "github.cli.repoIssueSource" => client.repo_issue_source(repo_path).await,
        "github.cli.prForBranch" => {
            let branch = params.get("branch").and_then(Value::as_str).unwrap_or("");
            let linked = params.get("linkedPRNumber").and_then(Value::as_u64);
            let fallback = params.get("fallbackPRNumber").and_then(Value::as_u64);
            client
                .pr_for_branch(repo_path, branch, linked, fallback)
                .await
        }
        "github.cli.hostedReviewForBranch" => {
            let branch = params.get("branch").and_then(Value::as_str).unwrap_or("");
            let linked = params
                .get("linkedGitHubPR")
                .or_else(|| params.get("linkedPRNumber"))
                .and_then(Value::as_u64);
            let fallback = params
                .get("fallbackGitHubPR")
                .or_else(|| params.get("fallbackPRNumber"))
                .and_then(Value::as_u64);
            let report = params
                .get("reportReadOutcome")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            client
                .hosted_review_for_branch(repo_path, branch, linked, fallback, report)
                .await
        }
        "github.cli.getCreationEligibility" => {
            let cp = CreationEligibilityParams {
                branch: params
                    .get("branch")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                base: params
                    .get("base")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                worktree_path: params
                    .get("worktreePath")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                has_uncommitted_changes: params
                    .get("hasUncommittedChanges")
                    .and_then(Value::as_bool),
                has_upstream: params.get("hasUpstream").and_then(Value::as_bool),
                ahead: params.get("ahead").and_then(Value::as_u64),
                behind: params.get("behind").and_then(Value::as_u64),
                linked_github_pr: params.get("linkedGitHubPR").and_then(Value::as_u64),
                fallback_github_pr: params.get("fallbackGitHubPR").and_then(Value::as_u64),
            };
            client.get_creation_eligibility(repo_path, &cp).await
        }
        "github.cli.createPr" => {
            let cp = CreatePrParams {
                base: params
                    .get("base")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                head: params
                    .get("head")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                title: params
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                body: params
                    .get("body")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                draft: params
                    .get("draft")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            };
            client.create_pr(repo_path, &cp).await
        }
        "github.cli.createStackedPr" => {
            let cp = CreatePrParams {
                base: params
                    .get("base")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                head: params
                    .get("head")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                title: params
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                body: params
                    .get("body")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                draft: params
                    .get("draft")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            };
            client.create_stacked_pr(repo_path, &cp).await
        }
        "github.cli.listWorkItems" => {
            let lp = ListWorkItemsParams {
                limit: params
                    .get("limit")
                    .and_then(Value::as_u64)
                    .and_then(|n| u32::try_from(n).ok()),
                query: params
                    .get("query")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                page: params
                    .get("page")
                    .and_then(Value::as_u64)
                    .and_then(|n| u32::try_from(n).ok()),
            };
            client.list_work_items(repo_path, &lp).await
        }
        "github.cli.countWorkItems" => {
            client
                .count_work_items(repo_path, params.get("query").and_then(Value::as_str))
                .await
        }
        "github.cli.listIssues" => {
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok());
            client.list_issues(repo_path, limit).await
        }
        "github.cli.getIssue" => {
            let number = params.get("number").and_then(Value::as_u64).unwrap_or(0);
            client
                .get_issue(repo_path_opt.as_deref(), number, explicit_repo.as_ref())
                .await
        }
        "github.cli.getWorkItem" => {
            let number = params.get("number").and_then(Value::as_u64).unwrap_or(0);
            let item_type = params.get("type").and_then(Value::as_str);
            client.get_work_item(repo_path, number, item_type).await
        }
        "github.cli.getWorkItemByOwnerRepo" => {
            let owner = params.get("owner").and_then(Value::as_str).unwrap_or("");
            let repo = params
                .get("ownerRepo")
                .or_else(|| params.get("repo"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let host = params.get("host").and_then(Value::as_str);
            let number = params.get("number").and_then(Value::as_u64).unwrap_or(0);
            let item_type = params.get("type").and_then(Value::as_str);
            client
                .get_work_item_by_owner_repo(owner, repo, host, number, item_type)
                .await
        }
        "github.cli.getWorkItemDetails" => {
            let number = params.get("number").and_then(Value::as_u64).unwrap_or(0);
            let item_type = params.get("type").and_then(Value::as_str);
            client
                .get_work_item_details(
                    repo_path_opt.as_deref(),
                    number,
                    item_type,
                    explicit_repo.as_ref(),
                )
                .await
        }
        "github.cli.createIssue" => {
            let title = params.get("title").and_then(Value::as_str).unwrap_or("");
            let body = params.get("body").and_then(Value::as_str).unwrap_or("");
            let labels = extract_string_vec(&params, "labels");
            let assignees = extract_string_vec(&params, "assignees");
            client
                .create_issue(repo_path, title, body, &labels, &assignees)
                .await
        }
        "github.cli.updateIssue" => {
            let number = params.get("number").and_then(Value::as_u64).unwrap_or(0);
            let updates = params.get("updates").unwrap_or(&Value::Null);
            client
                .update_issue(
                    repo_path_opt.as_deref(),
                    number,
                    updates,
                    explicit_repo.as_ref(),
                )
                .await
        }
        "github.cli.addIssueComment" => {
            let number = params.get("number").and_then(Value::as_u64).unwrap_or(0);
            let body = params.get("body").and_then(Value::as_str).unwrap_or("");
            client
                .add_issue_comment(
                    repo_path_opt.as_deref(),
                    number,
                    body,
                    explicit_repo.as_ref(),
                )
                .await
        }
        "github.cli.addPrReviewComment" => {
            let rp = AddPrReviewCommentParams {
                pr_number: params.get("prNumber").and_then(Value::as_u64).unwrap_or(0),
                commit_id: params
                    .get("commitId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                path: params
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                line: params.get("line").and_then(Value::as_u64).unwrap_or(0),
                start_line: params.get("startLine").and_then(Value::as_u64),
                body: params
                    .get("body")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                pr_repo: explicit_repo,
            };
            client
                .add_pr_review_comment(repo_path_opt.as_deref(), &rp)
                .await
        }
        "github.cli.addPrReviewCommentReply" => {
            let pr_number = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            let comment_id = params.get("commentId").and_then(Value::as_u64).unwrap_or(0);
            let body = params.get("body").and_then(Value::as_str).unwrap_or("");
            client
                .add_pr_review_comment_reply(
                    repo_path_opt.as_deref(),
                    pr_number,
                    comment_id,
                    body,
                    explicit_repo.as_ref(),
                )
                .await
        }
        "github.cli.prChecks" => {
            let pr_number = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            client
                .pr_checks(repo_path_opt.as_deref(), pr_number, explicit_repo.as_ref())
                .await
        }
        "github.cli.prCheckDetails" => {
            let cp = PrCheckDetailsParams {
                check_run_id: params.get("checkRunId").and_then(Value::as_u64),
                workflow_run_id: params.get("workflowRunId").and_then(Value::as_u64),
                check_name: params
                    .get("checkName")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                url: params
                    .get("url")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                pr_repo: explicit_repo,
            };
            client.pr_check_details(repo_path_opt.as_deref(), &cp).await
        }
        "github.cli.rerunPrChecks" => {
            let pr_number = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            let failed_only = params
                .get("failedOnly")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            client
                .rerun_pr_checks(
                    repo_path_opt.as_deref(),
                    pr_number,
                    failed_only,
                    explicit_repo.as_ref(),
                )
                .await
        }
        "github.cli.prComments" => {
            let pr_number = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            client
                .pr_comments(repo_path_opt.as_deref(), pr_number, explicit_repo.as_ref())
                .await
        }
        "github.cli.prFileContents" => {
            let fp = PrFileContentsParams {
                path: params
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                old_path: params
                    .get("oldPath")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                status: params
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("modified")
                    .to_owned(),
                head_sha: params
                    .get("headSha")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                base_sha: params
                    .get("baseSha")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                pr_repo: explicit_repo,
            };
            client.pr_file_contents(repo_path_opt.as_deref(), &fp).await
        }
        "github.cli.setPrCommentReaction" => {
            let subject_id = params
                .get("reactionSubjectId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let content = params.get("content").and_then(Value::as_str).unwrap_or("");
            let reacted = params
                .get("reacted")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let host = explicit_repo
                .as_ref()
                .and_then(|s| s.host.as_deref())
                .or_else(|| params.get("host").and_then(Value::as_str));
            client
                .set_pr_comment_reaction(subject_id, content, reacted, host)
                .await
                .map(Value::Bool)
        }
        "github.cli.resolveReviewThread" => {
            let thread_id = params.get("threadId").and_then(Value::as_str).unwrap_or("");
            let resolve = params
                .get("resolve")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let host = explicit_repo
                .as_ref()
                .and_then(|s| s.host.as_deref())
                .or_else(|| params.get("host").and_then(Value::as_str));
            client
                .resolve_review_thread(thread_id, resolve, host)
                .await
                .map(Value::Bool)
        }
        "github.cli.mergePr" => {
            let pr_number = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            let method_str = params.get("method").and_then(Value::as_str);
            let sha = params.get("expectedHeadSha").and_then(Value::as_str);
            client
                .merge_pr(
                    repo_path_opt.as_deref(),
                    pr_number,
                    method_str,
                    sha,
                    explicit_repo.as_ref(),
                )
                .await
        }
        "github.cli.markPrReadyForReview" => {
            let pr_number = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            client
                .mark_pr_ready_for_review(
                    repo_path_opt.as_deref(),
                    pr_number,
                    explicit_repo.as_ref(),
                )
                .await
        }
        "github.cli.updatePrState" => {
            let pr_number = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            let state = params
                .get("updates")
                .and_then(|u| u.get("state"))
                .or_else(|| params.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("");
            client
                .update_pr_state(
                    repo_path_opt.as_deref(),
                    pr_number,
                    state,
                    explicit_repo.as_ref(),
                )
                .await
        }
        "github.cli.updatePrTitle" => {
            let pr_number = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            let title = params.get("title").and_then(Value::as_str).unwrap_or("");
            client
                .update_pr_title(
                    repo_path_opt.as_deref(),
                    pr_number,
                    title,
                    explicit_repo.as_ref(),
                )
                .await
                .map(Value::Bool)
        }
        "github.cli.setPrAutoMerge" => {
            let pr_number = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let method_str = params.get("method").and_then(Value::as_str);
            client
                .set_pr_auto_merge(
                    repo_path_opt.as_deref(),
                    pr_number,
                    enabled,
                    method_str,
                    explicit_repo.as_ref(),
                )
                .await
        }
        "github.cli.setPrFileViewed" => {
            let pr_id = params
                .get("pullRequestId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let path = params.get("path").and_then(Value::as_str).unwrap_or("");
            let viewed = params
                .get("viewed")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let host = explicit_repo
                .as_ref()
                .and_then(|s| s.host.as_deref())
                .or_else(|| params.get("host").and_then(Value::as_str));
            client
                .set_pr_file_viewed(pr_id, path, viewed, host)
                .await
                .map(Value::Bool)
        }
        "github.cli.requestPrReviewers" => {
            let pr_number = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            let reviewers = extract_string_vec(&params, "reviewers");
            client
                .request_pr_reviewers(
                    repo_path_opt.as_deref(),
                    pr_number,
                    &reviewers,
                    explicit_repo.as_ref(),
                )
                .await
        }
        "github.cli.removePrReviewers" => {
            let pr_number = params.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
            let reviewers = extract_string_vec(&params, "reviewers");
            client
                .remove_pr_reviewers(
                    repo_path_opt.as_deref(),
                    pr_number,
                    &reviewers,
                    explicit_repo.as_ref(),
                )
                .await
        }
        "github.cli.listLabels" => {
            client
                .list_labels(repo_path_opt.as_deref(), explicit_repo.as_ref())
                .await
        }
        "github.cli.listAssignableUsers" => {
            client
                .list_assignable_users(repo_path_opt.as_deref(), explicit_repo.as_ref())
                .await
        }
        "github.cli.listBindableAccounts" => {
            client
                .list_bindable_accounts(repo_path_opt.as_deref())
                .await
        }
        "github.cli.validateAccountBinding" => {
            let host = params.get("host").and_then(Value::as_str).unwrap_or("");
            let user = params.get("user").and_then(Value::as_str).unwrap_or("");
            client
                .validate_account_binding(repo_path_opt.as_deref(), host, user)
                .await
        }
        "github.cli.project.listAccessible" => {
            client
                .project_list_accessible(params.get("host").and_then(Value::as_str))
                .await
        }
        "github.cli.project.resolveRef" => {
            let input = params.get("input").and_then(Value::as_str).unwrap_or("");
            client
                .project_resolve_ref(input, params.get("host").and_then(Value::as_str))
                .await
        }
        "github.cli.project.listViews" => {
            let owner = params.get("owner").and_then(Value::as_str).unwrap_or("");
            let owner_type = params
                .get("ownerType")
                .and_then(Value::as_str)
                .unwrap_or("organization");
            let project_number = params
                .get("projectNumber")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            client
                .project_list_views(
                    owner,
                    owner_type,
                    project_number,
                    params.get("host").and_then(Value::as_str),
                )
                .await
        }
        "github.cli.project.viewTable" => {
            let vp = ProjectViewTableParams {
                owner: params
                    .get("owner")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                owner_type: params
                    .get("ownerType")
                    .and_then(Value::as_str)
                    .unwrap_or("organization")
                    .to_owned(),
                project_number: params
                    .get("projectNumber")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                host: params
                    .get("host")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                view_id: params
                    .get("viewId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                view_number: params.get("viewNumber").and_then(Value::as_u64),
                view_name: params
                    .get("viewName")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                query_override: params
                    .get("queryOverride")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            };
            client.project_view_table(&vp).await
        }
        "github.cli.project.updateItemField" => {
            let project_id = params
                .get("projectId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let item_id = params.get("itemId").and_then(Value::as_str).unwrap_or("");
            let field_id = params.get("fieldId").and_then(Value::as_str).unwrap_or("");
            let value = params.get("value").unwrap_or(&Value::Null);
            let host = params.get("host").and_then(Value::as_str);
            client
                .project_update_item_field(project_id, item_id, field_id, value, host)
                .await
        }
        "github.cli.project.clearItemField" => {
            let project_id = params
                .get("projectId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let item_id = params.get("itemId").and_then(Value::as_str).unwrap_or("");
            let field_id = params.get("fieldId").and_then(Value::as_str).unwrap_or("");
            let host = params.get("host").and_then(Value::as_str);
            client
                .project_clear_item_field(project_id, item_id, field_id, host)
                .await
        }
        "github.cli.project.workItemDetailsBySlug" => {
            let slug = extract_top_level_slug(&params);
            let number = params.get("number").and_then(Value::as_u64).unwrap_or(0);
            let item_type = params.get("type").and_then(Value::as_str);
            match slug {
                Some(s) => match client
                    .get_work_item_details(None, number, item_type, Some(&s))
                    .await
                {
                    Ok(v) if v.is_object() => Ok(json!({ "ok": true, "details": v })),
                    Ok(_) => Ok(json!({
                        "ok": false,
                        "error": {
                            "type": "not_found",
                            "reason": "item_not_found",
                            "message": "Work item not found."
                        }
                    })),
                    Err(e) => Ok(json!({
                        "ok": false,
                        "error": classify_project_error(&e, s.host.as_deref())
                    })),
                },
                None => Ok(invalid_slug_project_error()),
            }
        }
        "github.cli.project.updateIssueBySlug" => match extract_top_level_slug(&params) {
            Some(s) => {
                let number = params.get("number").and_then(Value::as_u64).unwrap_or(0);
                let updates = params.get("updates").unwrap_or(&Value::Null);
                match client.update_issue(None, number, updates, Some(&s)).await {
                    Ok(res) => {
                        if res.get("ok").and_then(Value::as_bool) == Some(true) {
                            Ok(json!({ "ok": true }))
                        } else {
                            let msg = res
                                .get("error")
                                .and_then(Value::as_str)
                                .unwrap_or("Failed to update issue.");
                            Ok(json!({
                                "ok": false,
                                "error": classify_project_error(msg, s.host.as_deref())
                            }))
                        }
                    }
                    Err(e) => Err(e),
                }
            }
            None => Ok(invalid_slug_project_error()),
        },
        "github.cli.project.updatePullRequestBySlug" => match extract_top_level_slug(&params) {
            Some(s) => {
                let number = params.get("number").and_then(Value::as_u64).unwrap_or(0);
                let updates = params.get("updates").unwrap_or(&Value::Null);
                client
                    .project_update_pull_request_by_slug(&s, number, updates)
                    .await
            }
            None => Ok(invalid_slug_project_error()),
        },
        "github.cli.project.addIssueCommentBySlug" => match extract_top_level_slug(&params) {
            Some(s) => {
                let number = params.get("number").and_then(Value::as_u64).unwrap_or(0);
                let body = params.get("body").and_then(Value::as_str).unwrap_or("");
                match client.add_issue_comment(None, number, body, Some(&s)).await {
                    Ok(res) => {
                        if res.get("ok").and_then(Value::as_bool) == Some(true) {
                            Ok(res)
                        } else {
                            let msg = res
                                .get("error")
                                .and_then(Value::as_str)
                                .unwrap_or("Failed to add comment.");
                            Ok(json!({
                                "ok": false,
                                "error": classify_project_error(msg, s.host.as_deref())
                            }))
                        }
                    }
                    Err(e) => Err(e),
                }
            }
            None => Ok(invalid_slug_project_error()),
        },
        "github.cli.project.updateIssueCommentBySlug" => match extract_top_level_slug(&params) {
            Some(s) => {
                let comment_id = params.get("commentId").and_then(Value::as_u64).unwrap_or(0);
                let body = params.get("body").and_then(Value::as_str).unwrap_or("");
                client
                    .project_update_issue_comment_by_slug(&s, comment_id, body)
                    .await
            }
            None => Ok(invalid_slug_project_error()),
        },
        "github.cli.project.deleteIssueCommentBySlug" => match extract_top_level_slug(&params) {
            Some(s) => {
                let comment_id = params.get("commentId").and_then(Value::as_u64).unwrap_or(0);
                client
                    .project_delete_issue_comment_by_slug(&s, comment_id)
                    .await
            }
            None => Ok(invalid_slug_project_error()),
        },
        "github.cli.project.listLabelsBySlug" => match extract_top_level_slug(&params) {
            Some(s) => match client.list_labels(None, Some(&s)).await {
                Ok(labels) => Ok(json!({ "ok": true, "labels": labels })),
                Err(e) => Ok(json!({
                    "ok": false,
                    "error": classify_project_error(&e, s.host.as_deref())
                })),
            },
            None => Ok(invalid_slug_project_error()),
        },
        "github.cli.project.listAssignableUsersBySlug" => match extract_top_level_slug(&params) {
            Some(s) => match client.list_assignable_users(None, Some(&s)).await {
                Ok(users) => Ok(json!({ "ok": true, "users": users })),
                Err(e) => Ok(json!({
                    "ok": false,
                    "error": classify_project_error(&e, s.host.as_deref())
                })),
            },
            None => Ok(invalid_slug_project_error()),
        },
        "github.cli.project.listIssueTypesBySlug" => match extract_top_level_slug(&params) {
            Some(s) => client.project_list_issue_types_by_slug(&s).await,
            None => Ok(invalid_slug_project_error()),
        },
        "github.cli.project.updateIssueTypeBySlug" => match extract_top_level_slug(&params) {
            Some(s) => {
                let number = params.get("number").and_then(Value::as_u64).unwrap_or(0);
                let issue_type_id = params.get("issueTypeId").and_then(Value::as_str);
                client
                    .project_update_issue_type_by_slug(&s, number, issue_type_id)
                    .await
            }
            None => Ok(invalid_slug_project_error()),
        },
        _ => return None,
    };

    Some(res)
}

/// Parses a Git remote URL into a GitHub `owner/repo` (+ optional GHES `host`).
/// Rejects non-GitHub hosts (e.g., GitLab, Bitbucket), malformed URLs, and path traversal.
pub fn parse_github_slug(remote_url: &str) -> Option<GitHubRepoSlug> {
    let trimmed = remote_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }

    let (host_lower, path_part) = if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .or_else(|| trimmed.strip_prefix("ssh://"))
    {
        let (authority, path) = rest.split_once('/')?;
        if authority.is_empty()
            || authority.contains('?')
            || authority.contains('#')
            || authority.chars().any(char::is_whitespace)
        {
            return None;
        }
        let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
        let host = host_port.split_once(':').map_or(host_port, |(h, _)| h);
        (host.to_ascii_lowercase(), path)
    } else if let Some((user_part, after_at)) = trimmed.split_once('@') {
        if user_part.is_empty()
            || user_part
                .chars()
                .any(|c| matches!(c, '/' | ':' | '\\') || c.is_whitespace())
        {
            return None;
        }
        let (host_raw, path) = after_at.split_once(':')?;
        let host = host_raw.split_once(':').map_or(host_raw, |(h, _)| h);
        (host.to_ascii_lowercase(), path)
    } else {
        return None;
    };

    if !is_github_host(&host_lower) || validate_hostname(&host_lower).is_err() {
        return None;
    }

    let before_query = path_part.split(['?', '#']).next().unwrap_or("");
    let trimmed_path = before_query.trim_matches('/');
    let stripped = trimmed_path.strip_suffix(".git").unwrap_or(trimmed_path);
    let segments: Vec<&str> = stripped.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() != 2 {
        return None;
    }
    let owner = segments[0];
    let repo = segments[1];
    if !is_valid_github_segment(owner) || !is_valid_github_segment(repo) {
        return None;
    }

    let host = if host_lower == "github.com" {
        None
    } else {
        Some(host_lower)
    };
    Some(GitHubRepoSlug {
        owner: owner.to_owned(),
        repo: repo.to_owned(),
        host,
    })
}

/// Resolves the `origin` remote URL of `repo_path` via `git remote get-url origin` and parses
/// its GitHub `owner/repo` slug.
pub async fn resolve_repo_slug(repo_path: &str) -> Result<Option<GitHubRepoSlug>, String> {
    resolve_remote_slug(repo_path, "origin").await
}

async fn resolve_remote_slug(
    repo_path: &str,
    remote_name: &str,
) -> Result<Option<GitHubRepoSlug>, String> {
    let trimmed = repo_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Ok(None);
    }
    let out = run_git(Path::new(trimmed), &["remote", "get-url", remote_name]).await;
    match out {
        Ok(url) => Ok(parse_github_slug(&url)),
        Err(_) => Ok(None),
    }
}

async fn run_git(repo_path: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args);
    cmd.current_dir(repo_path);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    let child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn git: {e}"))?;
    let output = tokio::time::timeout(
        Duration::from_secs(DEFAULT_GIT_TIMEOUT_SECS),
        child.wait_with_output(),
    )
    .await
    .map_err(|_| "git command timed out".to_owned())?
    .map_err(|e| format!("failed to wait on git: {e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

async fn is_git_dirty(repo_path: &str) -> Result<bool, String> {
    let out = run_git(Path::new(repo_path), &["status", "--porcelain"]).await?;
    Ok(!out.trim().is_empty())
}

async fn detect_default_branch(repo_path: &str) -> Option<String> {
    if let Ok(sym) = run_git(
        Path::new(repo_path),
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    )
    .await
    {
        let clean = sym.strip_prefix("origin/").unwrap_or(&sym).trim();
        if !clean.is_empty() {
            return Some(clean.to_owned());
        }
    }
    for candidate in ["main", "master"] {
        if run_git(
            Path::new(repo_path),
            &["rev-parse", "--verify", "--quiet", candidate],
        )
        .await
        .is_ok()
        {
            return Some(candidate.to_owned());
        }
    }
    None
}

async fn last_commit_subject(repo_path: &str) -> Option<String> {
    let subject = run_git(Path::new(repo_path), &["log", "-1", "--pretty=%s"])
        .await
        .ok()?;
    let trimmed = subject.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn is_github_host(host_lower: &str) -> bool {
    if host_lower == "github.com" || host_lower.ends_with(".ghe.com") {
        return true;
    }
    host_lower.split('.').any(|label| label == "github")
}

fn is_valid_github_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg != "."
        && seg != ".."
        && seg.len() <= 100
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn is_allowed_gh_env_key(key: &str) -> bool {
    matches!(
        key,
        "GH_TOKEN" | "GITHUB_TOKEN" | "GH_ENTERPRISE_TOKEN" | "GH_HOST" | "GH_CONFIG_DIR"
    )
}

fn validate_argv(args: &[String], allow_multiline: bool) -> Result<(), String> {
    for arg in args {
        if arg.contains('\0') {
            return Err("CLI argument contains NUL byte".to_owned());
        }
        if !allow_multiline && arg.chars().any(char::is_control) {
            return Err("CLI argument contains control character".to_owned());
        }
    }
    Ok(())
}

fn validate_hostname(host: &str) -> Result<(), String> {
    let trimmed = host.trim();
    if trimmed.is_empty()
        || trimmed.len() > 253
        || trimmed.starts_with('-')
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    {
        return Err(format!("invalid GitHub hostname '{host}'"));
    }
    Ok(())
}

fn validate_slug(slug: &GitHubRepoSlug) -> Result<(), String> {
    if !is_valid_github_segment(&slug.owner) || !is_valid_github_segment(&slug.repo) {
        return Err(format!(
            "invalid GitHub repository slug '{}/{}'",
            slug.owner, slug.repo
        ));
    }
    if let Some(ref host) = slug.host
        && !host.is_empty()
    {
        validate_hostname(host)?;
    }
    Ok(())
}

fn validate_branch_name(branch: &str) -> Result<(), String> {
    let trimmed = branch.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(format!("invalid branch name '{branch}'"));
    }
    Ok(())
}

fn validate_login_token(login: &str) -> Result<(), String> {
    let trimmed = login.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.len() > 255
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(format!("invalid GitHub username '{login}'"));
    }
    Ok(())
}

fn validate_node_id(id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 256
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'='))
    {
        return Err(format!("invalid GitHub GraphQL node ID '{id}'"));
    }
    Ok(())
}

fn validate_graphql_var_name(name: &str) -> Result<(), String> {
    if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return Err(format!("invalid GraphQL variable name '{name}'"));
    }
    Ok(())
}

fn validate_git_sha(sha: &str) -> Result<(), String> {
    if sha.len() < 7 || sha.len() > 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("invalid Git SHA '{sha}'"));
    }
    Ok(())
}

fn first_non_empty<'a>(candidates: &[&'a str]) -> Option<&'a str> {
    candidates.iter().map(|s| s.trim()).find(|s| !s.is_empty())
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn detect_env_token_source(
    overrides: &BTreeMap<String, Zeroizing<String>>,
) -> Option<&'static str> {
    if overrides.contains_key("GH_TOKEN") || std::env::var_os("GH_TOKEN").is_some() {
        Some("GH_TOKEN")
    } else if overrides.contains_key("GITHUB_TOKEN") || std::env::var_os("GITHUB_TOKEN").is_some() {
        Some("GITHUB_TOKEN")
    } else {
        None
    }
}

struct AuthAccountBuilder {
    host: Option<String>,
    user: Option<String>,
    active: bool,
    source: &'static str,
    env_token: Option<&'static str>,
    scopes: Vec<String>,
}

impl AuthAccountBuilder {
    fn new() -> Self {
        Self {
            host: None,
            user: None,
            active: false,
            source: "keyring",
            env_token: None,
            scopes: Vec::new(),
        }
    }

    fn flush(&mut self, accounts: &mut Vec<Value>) {
        if let Some(u) = self.user.take() {
            accounts.push(json!({
                "host": self.host.as_deref().unwrap_or("github.com"),
                "user": u,
                "active": self.active,
                "envToken": self.env_token,
                "source": self.source,
                "scopes": std::mem::take(&mut self.scopes)
            }));
        }
        self.active = false;
        self.source = "keyring";
        self.env_token = None;
    }
}

pub fn parse_gh_auth_status(output: &str) -> Vec<Value> {
    let mut accounts: Vec<Value> = Vec::new();
    let mut builder = AuthAccountBuilder::new();

    for raw_line in output.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !raw_line.starts_with(' ')
            && !raw_line.starts_with('\t')
            && !trimmed.starts_with('-')
            && trimmed.contains('.')
            && !trimmed.contains(' ')
        {
            builder.flush(&mut accounts);
            builder.host = Some(trimmed.trim_end_matches(':').to_ascii_lowercase());
            continue;
        }
        if let Some(idx) = trimmed.find("Logged in to ") {
            builder.flush(&mut accounts);
            let rest = &trimmed[idx + "Logged in to ".len()..];
            if let Some((h, after_host)) = rest.split_once(" account ") {
                builder.host = Some(h.trim().to_ascii_lowercase());
                let user_part = after_host
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .trim_matches(|c: char| matches!(c, '(' | ')' | ','));
                if !user_part.is_empty() {
                    builder.user = Some(user_part.to_owned());
                }
                if after_host.contains("GH_TOKEN") {
                    builder.source = "env";
                    builder.env_token = Some("GH_TOKEN");
                } else if after_host.contains("GITHUB_TOKEN") {
                    builder.source = "env";
                    builder.env_token = Some("GITHUB_TOKEN");
                }
            }
            continue;
        }
        if let Some(after) = trimmed.strip_prefix("- Active account:") {
            builder.active = after.trim().eq_ignore_ascii_case("true");
            continue;
        }
        if let Some(idx) = trimmed.find("Token scopes:") {
            let after = trimmed[idx + "Token scopes:".len()..].trim();
            builder.scopes = after
                .split(',')
                .map(|s| s.trim().trim_matches('\'').trim_matches('"').to_owned())
                .filter(|s| !s.is_empty())
                .collect();
        }
    }

    builder.flush(&mut accounts);

    let has_active = accounts
        .iter()
        .any(|a| a.get("active").and_then(Value::as_bool) == Some(true));
    if !has_active && let Some(first) = accounts.first_mut().and_then(Value::as_object_mut) {
        first.insert("active".to_owned(), Value::Bool(true));
    }

    accounts
}

fn parse_gh_version_supports_multi_account(stdout: &str) -> &'static str {
    for token in stdout.split_whitespace() {
        let mut parts = token.split('.');
        if let (Some(maj_s), Some(min_s)) = (parts.next(), parts.next())
            && let (Ok(maj), Ok(min)) = (maj_s.parse::<u32>(), min_s.parse::<u32>())
        {
            if maj > 2 || (maj == 2 && min >= 40) {
                return "supported";
            }
            return "unsupported";
        }
    }
    "unknown"
}

fn select_best_pr_for_branch(prs: &[Value]) -> Option<&Value> {
    prs.iter()
        .find(|p| {
            p.get("state")
                .and_then(Value::as_str)
                .is_some_and(|s| s.eq_ignore_ascii_case("OPEN"))
        })
        .or_else(|| {
            prs.iter().find(|p| {
                p.get("state")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.eq_ignore_ascii_case("MERGED"))
            })
        })
        .or_else(|| prs.first())
}

pub fn normalize_pr_state(raw_state: &str, is_draft: bool) -> &'static str {
    let upper = raw_state.trim().to_ascii_uppercase();
    match upper.as_str() {
        "MERGED" => "merged",
        "CLOSED" => "closed",
        _ if is_draft => "draft",
        _ => "open",
    }
}

pub fn normalize_checks_rollup(rollup: Option<&Value>) -> (String, Value, Vec<String>) {
    let Some(arr) = rollup.and_then(Value::as_array) else {
        return (
            "neutral".to_owned(),
            json!({
                "state": "none",
                "total": 0,
                "passed": 0,
                "failed": 0,
                "pending": 0,
                "neutral": 0
            }),
            Vec::new(),
        );
    };

    let mut passed = 0u64;
    let mut failed = 0u64;
    let mut pending = 0u64;
    let mut neutral = 0u64;
    let mut failing_names = Vec::new();

    for entry in arr {
        let name = entry
            .get("name")
            .or_else(|| entry.get("context"))
            .and_then(Value::as_str)
            .unwrap_or("Check");
        let conclusion = entry
            .get("conclusion")
            .or_else(|| entry.get("state"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_uppercase();
        let status = entry
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_uppercase();

        if matches!(
            conclusion.as_str(),
            "FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED" | "STARTUP_FAILURE"
        ) {
            failed += 1;
            failing_names.push(name.to_owned());
        } else if matches!(
            status.as_str(),
            "QUEUED" | "IN_PROGRESS" | "PENDING" | "WAITING" | "REQUESTED"
        ) || matches!(conclusion.as_str(), "PENDING" | "EXPECTED" | "")
        {
            pending += 1;
        } else if matches!(conclusion.as_str(), "SUCCESS") {
            passed += 1;
        } else {
            neutral += 1;
        }
    }

    let total = passed + failed + pending + neutral;
    let state = if total == 0 {
        "none"
    } else if failed > 0 {
        "failure"
    } else if pending > 0 {
        "pending"
    } else if passed > 0 {
        "success"
    } else {
        "neutral"
    };
    let check_status = if state == "none" { "neutral" } else { state };

    (
        check_status.to_owned(),
        json!({
            "state": state,
            "total": total,
            "passed": passed,
            "failed": failed,
            "pending": pending,
            "neutral": neutral
        }),
        failing_names,
    )
}

pub fn normalize_pr_info(raw: &Value, slug: &GitHubRepoSlug) -> Value {
    let is_draft = raw.get("isDraft").and_then(Value::as_bool).unwrap_or(false);
    let state = normalize_pr_state(
        raw.get("state").and_then(Value::as_str).unwrap_or("OPEN"),
        is_draft,
    );
    let (checks_status, checks_summary, failing_names) =
        normalize_checks_rollup(raw.get("statusCheckRollup"));
    let mergeable = match raw
        .get("mergeable")
        .and_then(Value::as_str)
        .unwrap_or("UNKNOWN")
        .to_ascii_uppercase()
        .as_str()
    {
        "MERGEABLE" => "MERGEABLE",
        "CONFLICTING" => "CONFLICTING",
        _ => "UNKNOWN",
    };
    let review_decision = raw
        .get("reviewDecision")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED"));

    json!({
        "number": raw.get("number").and_then(Value::as_u64).unwrap_or(0),
        "title": raw.get("title").and_then(Value::as_str).unwrap_or(""),
        "state": state,
        "url": raw.get("url").and_then(Value::as_str).unwrap_or(""),
        "checksStatus": checks_status,
        "checksSummary": checks_summary,
        "updatedAt": raw.get("updatedAt").and_then(Value::as_str).unwrap_or(""),
        "mergeable": mergeable,
        "reviewDecision": review_decision,
        "autoMergeEnabled": raw.get("autoMergeRequest").is_some_and(|v| !v.is_null()),
        "mergeStateStatus": raw.get("mergeStateStatus").and_then(Value::as_str),
        "headSha": raw.get("headRefOid").and_then(Value::as_str),
        "baseRefName": raw.get("baseRefName").and_then(Value::as_str),
        "headRefName": raw.get("headRefName").and_then(Value::as_str),
        "failingCheckNames": failing_names,
        "prRepo": slug
    })
}

fn pr_info_to_hosted_review(pr: &Value, slug: Option<&GitHubRepoSlug>) -> Value {
    json!({
        "provider": "github",
        "number": pr.get("number").and_then(Value::as_u64).unwrap_or(0),
        "title": pr.get("title").and_then(Value::as_str).unwrap_or(""),
        "state": pr.get("state").and_then(Value::as_str).unwrap_or("open"),
        "url": pr.get("url").and_then(Value::as_str).unwrap_or(""),
        "status": pr.get("checksStatus").and_then(Value::as_str).unwrap_or("neutral"),
        "checksSummary": pr.get("checksSummary").cloned(),
        "updatedAt": pr.get("updatedAt").and_then(Value::as_str).unwrap_or(""),
        "mergeable": pr.get("mergeable").and_then(Value::as_str).unwrap_or("UNKNOWN"),
        "reviewDecision": pr.get("reviewDecision").cloned().unwrap_or(Value::Null),
        "autoMergeEnabled": pr.get("autoMergeEnabled").and_then(Value::as_bool).unwrap_or(false),
        "mergeStateStatus": pr.get("mergeStateStatus").cloned().unwrap_or(Value::Null),
        "headSha": pr.get("headSha").cloned(),
        "githubRepository": slug,
        "baseRefName": pr.get("baseRefName").cloned(),
    })
}

fn normalize_issue_info(raw: &Value) -> Value {
    let labels: Vec<String> = raw
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|l| {
                    l.as_str()
                        .or_else(|| l.get("name").and_then(Value::as_str))
                        .map(ToOwned::to_owned)
                })
                .collect()
        })
        .unwrap_or_default();
    let state = if raw
        .get("state")
        .and_then(Value::as_str)
        .is_some_and(|s| s.eq_ignore_ascii_case("CLOSED"))
    {
        "closed"
    } else {
        "open"
    };
    let mut out = json!({
        "number": raw.get("number").and_then(Value::as_u64).unwrap_or(0),
        "title": raw.get("title").and_then(Value::as_str).unwrap_or(""),
        "state": state,
        "url": raw.get("url").and_then(Value::as_str).unwrap_or(""),
        "labels": labels
    });
    if let Some(body) = raw.get("body").and_then(Value::as_str)
        && let Some(obj) = out.as_object_mut()
    {
        obj.insert("description".to_owned(), Value::String(body.to_owned()));
    }
    out
}

pub fn normalize_issue_work_item(raw: &Value, slug: &GitHubRepoSlug) -> Value {
    let number = raw.get("number").and_then(Value::as_u64).unwrap_or(0);
    let labels: Vec<String> = raw
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|l| l.get("name").and_then(Value::as_str).map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let state = if raw
        .get("state")
        .and_then(Value::as_str)
        .is_some_and(|s| s.eq_ignore_ascii_case("CLOSED"))
    {
        "closed"
    } else {
        "open"
    };
    let author = raw
        .get("author")
        .and_then(|a| a.get("login"))
        .and_then(Value::as_str);
    let assignees: Vec<Value> = raw
        .get("assignees")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|u| {
                    let login = u.get("login").and_then(Value::as_str)?;
                    Some(json!({
                        "login": login,
                        "name": u.get("name").and_then(Value::as_str),
                        "avatarUrl": u.get("avatarUrl").and_then(Value::as_str).unwrap_or("")
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    let comment_count = raw
        .get("comments")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);

    json!({
        "id": format!("issue:{}/{}:{number}", slug.owner, slug.repo),
        "type": "issue",
        "number": number,
        "title": raw.get("title").and_then(Value::as_str).unwrap_or(""),
        "state": state,
        "url": raw.get("url").and_then(Value::as_str).unwrap_or(""),
        "labels": labels,
        "updatedAt": raw.get("updatedAt").and_then(Value::as_str).unwrap_or(""),
        "createdAt": raw.get("createdAt").and_then(Value::as_str),
        "author": author,
        "commentCount": comment_count,
        "assignees": assignees,
        "prRepo": slug
    })
}

pub fn normalize_pr_work_item(raw: &Value, slug: &GitHubRepoSlug) -> Value {
    let number = raw.get("number").and_then(Value::as_u64).unwrap_or(0);
    let is_draft = raw.get("isDraft").and_then(Value::as_bool).unwrap_or(false);
    let state = normalize_pr_state(
        raw.get("state").and_then(Value::as_str).unwrap_or("OPEN"),
        is_draft,
    );
    let labels: Vec<String> = raw
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|l| l.get("name").and_then(Value::as_str).map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let author = raw
        .get("author")
        .and_then(|a| a.get("login"))
        .and_then(Value::as_str);
    let (_, checks_summary, _) = normalize_checks_rollup(raw.get("statusCheckRollup"));
    let mergeable = match raw
        .get("mergeable")
        .and_then(Value::as_str)
        .unwrap_or("UNKNOWN")
        .to_ascii_uppercase()
        .as_str()
    {
        "MERGEABLE" => "MERGEABLE",
        "CONFLICTING" => "CONFLICTING",
        _ => "UNKNOWN",
    };
    let review_decision = raw
        .get("reviewDecision")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED"));

    json!({
        "id": format!("pr:{}/{}:{number}", slug.owner, slug.repo),
        "type": "pr",
        "number": number,
        "title": raw.get("title").and_then(Value::as_str).unwrap_or(""),
        "state": state,
        "url": raw.get("url").and_then(Value::as_str).unwrap_or(""),
        "labels": labels,
        "updatedAt": raw.get("updatedAt").and_then(Value::as_str).unwrap_or(""),
        "createdAt": raw.get("createdAt").and_then(Value::as_str),
        "author": author,
        "branchName": raw.get("headRefName").and_then(Value::as_str),
        "baseRefName": raw.get("baseRefName").and_then(Value::as_str),
        "headSha": raw.get("headRefOid").and_then(Value::as_str),
        "prRepo": slug,
        "additions": raw.get("additions").and_then(Value::as_u64),
        "deletions": raw.get("deletions").and_then(Value::as_u64),
        "changedFiles": raw.get("changedFiles").and_then(Value::as_u64),
        "reviewDecision": review_decision,
        "checksSummary": checks_summary,
        "mergeable": mergeable,
        "mergeStateStatus": raw.get("mergeStateStatus").and_then(Value::as_str),
        "isCrossRepository": raw.get("isCrossRepository").and_then(Value::as_bool),
        "maintainerCanModify": raw.get("maintainerCanModify").and_then(Value::as_bool)
    })
}

fn normalize_pr_checks_from_rollup(rollup: Option<&Value>) -> Vec<Value> {
    let Some(arr) = rollup.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .map(|entry| {
            let url = entry
                .get("detailsUrl")
                .or_else(|| entry.get("targetUrl"))
                .and_then(Value::as_str);
            let raw_status = entry
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("COMPLETED")
                .to_ascii_lowercase();
            let status = match raw_status.as_str() {
                "queued" | "waiting" | "pending" => "queued",
                "in_progress" => "in_progress",
                _ => "completed",
            };
            let conclusion = entry
                .get("conclusion")
                .or_else(|| entry.get("state"))
                .and_then(Value::as_str)
                .map(|c| match c.to_ascii_lowercase().as_str() {
                    "success" => "success",
                    "failure" | "error" | "startup_failure" => "failure",
                    "cancelled" => "cancelled",
                    "timed_out" => "timed_out",
                    "skipped" => "skipped",
                    "action_required" => "action_required",
                    "pending" | "expected" => "pending",
                    _ => "neutral",
                });
            let workflow_run_id = url.and_then(parse_workflow_run_id_from_url);
            json!({
                "name": entry.get("name").or_else(|| entry.get("context")).and_then(Value::as_str).unwrap_or("Check"),
                "status": status,
                "conclusion": conclusion,
                "url": url,
                "startedAt": entry.get("startedAt").and_then(Value::as_str),
                "completedAt": entry.get("completedAt").and_then(Value::as_str),
                "workflowRunId": workflow_run_id
            })
        })
        .collect()
}

fn normalize_gh_pr_check_entry(entry: &Value) -> Value {
    let bucket = entry
        .get("bucket")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let state = entry
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let (status, conclusion) = match bucket.as_str() {
        "pass" => ("completed", Some("success")),
        "fail" => ("completed", Some("failure")),
        "cancel" => ("completed", Some("cancelled")),
        "skipping" => ("completed", Some("skipped")),
        "pending" => ("in_progress", Some("pending")),
        _ => match state.as_str() {
            "success" => ("completed", Some("success")),
            "failure" | "error" => ("completed", Some("failure")),
            "pending" | "in_progress" | "queued" => ("in_progress", Some("pending")),
            _ => ("completed", Some("neutral")),
        },
    };
    let url = entry.get("link").and_then(Value::as_str);
    let workflow_run_id = url.and_then(parse_workflow_run_id_from_url);
    let check_run_id = url.and_then(parse_check_run_id_from_url);

    json!({
        "name": entry.get("name").and_then(Value::as_str).unwrap_or("Check"),
        "status": status,
        "conclusion": conclusion,
        "url": url,
        "startedAt": entry.get("startedAt").and_then(Value::as_str),
        "completedAt": entry.get("completedAt").and_then(Value::as_str),
        "checkRunId": check_run_id,
        "workflowRunId": workflow_run_id
    })
}

fn normalize_gh_view_comments(comments: Option<&Value>) -> Vec<Value> {
    let Some(arr) = comments.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .enumerate()
        .map(|(idx, c)| {
            let author_obj = c.get("author").unwrap_or(&Value::Null);
            let author = author_obj
                .get("login")
                .and_then(Value::as_str)
                .unwrap_or("ghost");
            json!({
                "id": u64::try_from(idx + 1).unwrap_or(1),
                "author": author,
                "authorAvatarUrl": author_obj.get("avatarUrl").and_then(Value::as_str).unwrap_or(""),
                "body": c.get("body").and_then(Value::as_str).unwrap_or(""),
                "createdAt": c.get("createdAt").and_then(Value::as_str).unwrap_or(""),
                "url": c.get("url").and_then(Value::as_str).unwrap_or(""),
                "reactionSubjectId": c.get("id").and_then(Value::as_str),
                "viewerDidAuthor": c.get("viewerDidAuthor").and_then(Value::as_bool)
            })
        })
        .collect()
}

fn normalize_rest_comment(c: &Value) -> Value {
    let user = c.get("user").unwrap_or(&Value::Null);
    let author = user.get("login").and_then(Value::as_str).unwrap_or("ghost");
    let is_bot = user
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|t| t.eq_ignore_ascii_case("Bot"));
    let mut out = json!({
        "id": c.get("id").and_then(Value::as_u64).unwrap_or(0),
        "author": author,
        "authorAvatarUrl": user.get("avatar_url").and_then(Value::as_str).unwrap_or(""),
        "body": c.get("body").and_then(Value::as_str).unwrap_or(""),
        "createdAt": c.get("created_at").and_then(Value::as_str).unwrap_or(""),
        "url": c.get("html_url").and_then(Value::as_str).unwrap_or(""),
        "reactionSubjectId": c.get("node_id").and_then(Value::as_str),
        "isBot": is_bot
    });
    if let Some(obj) = out.as_object_mut() {
        if let Some(path) = c.get("path").and_then(Value::as_str) {
            obj.insert("path".to_owned(), Value::String(path.to_owned()));
        }
        if let Some(line) = c
            .get("line")
            .or_else(|| c.get("original_line"))
            .and_then(Value::as_u64)
        {
            obj.insert("line".to_owned(), json!(line));
        }
        if let Some(start_line) = c
            .get("start_line")
            .or_else(|| c.get("original_start_line"))
            .and_then(Value::as_u64)
        {
            obj.insert("startLine".to_owned(), json!(start_line));
        }
        if let Some(hunk) = c.get("diff_hunk").and_then(Value::as_str) {
            obj.insert("diffHunk".to_owned(), Value::String(hunk.to_owned()));
        }
    }
    out
}

fn normalize_project_fields(nodes: Option<&Value>) -> Vec<Value> {
    let Some(arr) = nodes.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|f| {
            let id = f.get("id").and_then(Value::as_str)?;
            let name = f.get("name").and_then(Value::as_str).unwrap_or("");
            let data_type = f.get("dataType").and_then(Value::as_str).unwrap_or("TEXT");
            if data_type == "SINGLE_SELECT" {
                let options: Vec<Value> = f
                    .get("options")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|o| {
                        json!({
                            "id": o.get("id").and_then(Value::as_str).unwrap_or(""),
                            "name": o.get("name").and_then(Value::as_str).unwrap_or(""),
                            "color": o.get("color").and_then(Value::as_str).unwrap_or("GRAY"),
                        })
                    })
                    .collect();
                Some(json!({
                    "kind": "single-select",
                    "id": id,
                    "name": name,
                    "dataType": "SINGLE_SELECT",
                    "options": options
                }))
            } else if data_type == "ITERATION" {
                let cfg = f.get("configuration").unwrap_or(&Value::Null);
                let mut iterations = Vec::new();
                for (key, completed) in [("iterations", false), ("completedIterations", true)] {
                    if let Some(list) = cfg.get(key).and_then(Value::as_array) {
                        for it in list {
                            iterations.push(json!({
                                "id": it.get("id").and_then(Value::as_str).unwrap_or(""),
                                "title": it.get("title").and_then(Value::as_str).unwrap_or(""),
                                "startDate": it.get("startDate").and_then(Value::as_str).unwrap_or(""),
                                "duration": it.get("duration").and_then(Value::as_u64).unwrap_or(14),
                                "completed": completed
                            }));
                        }
                    }
                }
                Some(json!({
                    "kind": "iteration",
                    "id": id,
                    "name": name,
                    "dataType": "ITERATION",
                    "iterations": iterations
                }))
            } else {
                Some(json!({
                    "kind": "field",
                    "id": id,
                    "name": name,
                    "dataType": data_type
                }))
            }
        })
        .collect()
}

fn select_project_view(
    views: &[Value],
    view_id: Option<&str>,
    view_number: Option<u64>,
    view_name: Option<&str>,
) -> Option<Value> {
    if let Some(id) = view_id.filter(|s| !s.is_empty())
        && let Some(found) = views
            .iter()
            .find(|v| v.get("id").and_then(Value::as_str) == Some(id))
    {
        return Some(found.clone());
    }
    if let Some(num) = view_number
        && let Some(found) = views
            .iter()
            .find(|v| v.get("number").and_then(Value::as_u64) == Some(num))
    {
        return Some(found.clone());
    }
    if let Some(name) = view_name.filter(|s| !s.is_empty())
        && let Some(found) = views
            .iter()
            .find(|v| v.get("name").and_then(Value::as_str) == Some(name))
    {
        return Some(found.clone());
    }
    views
        .iter()
        .find(|v| v.get("layout").and_then(Value::as_str) == Some("TABLE_LAYOUT"))
        .or_else(|| views.first())
        .cloned()
}

fn normalize_project_row(node: &Value, position: usize) -> Value {
    let item_type = node
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("REDACTED");
    let content = node.get("content").unwrap_or(&Value::Null);
    let assignees: Vec<Value> = content
        .get("assignees")
        .and_then(|a| a.get("nodes"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|u| {
                    json!({
                        "login": u.get("login").and_then(Value::as_str).unwrap_or(""),
                        "name": u.get("name").and_then(Value::as_str),
                        "avatarUrl": u.get("avatarUrl").and_then(Value::as_str),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let labels: Vec<Value> = content
        .get("labels")
        .and_then(|l| l.get("nodes"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|l| {
                    json!({
                        "name": l.get("name").and_then(Value::as_str).unwrap_or(""),
                        "color": l.get("color").and_then(Value::as_str).unwrap_or("ededed"),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let mut field_values_map = HashMap::<String, Value>::new();
    if let Some(fv_nodes) = node
        .get("fieldValues")
        .and_then(|fv| fv.get("nodes"))
        .and_then(Value::as_array)
    {
        for fv in fv_nodes {
            let Some(field_id) = fv
                .get("field")
                .and_then(|f| f.get("id"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            let typename = fv.get("__typename").and_then(Value::as_str).unwrap_or("");
            let mapped = match typename {
                "ProjectV2ItemFieldSingleSelectValue" => Some(json!({
                    "kind": "single-select",
                    "fieldId": field_id,
                    "optionId": fv.get("optionId").and_then(Value::as_str).unwrap_or(""),
                    "name": fv.get("name").and_then(Value::as_str).unwrap_or(""),
                    "color": fv.get("color").and_then(Value::as_str).unwrap_or("GRAY"),
                })),
                "ProjectV2ItemFieldIterationValue" => Some(json!({
                    "kind": "iteration",
                    "fieldId": field_id,
                    "iterationId": fv.get("iterationId").and_then(Value::as_str).unwrap_or(""),
                    "title": fv.get("title").and_then(Value::as_str).unwrap_or(""),
                    "startDate": fv.get("startDate").and_then(Value::as_str).unwrap_or(""),
                    "duration": fv.get("duration").and_then(Value::as_u64).unwrap_or(14),
                    "fieldName": fv.get("field").and_then(|f| f.get("name")).and_then(Value::as_str),
                })),
                "ProjectV2ItemFieldTextValue" => Some(json!({
                    "kind": "text",
                    "fieldId": field_id,
                    "text": fv.get("text").and_then(Value::as_str).unwrap_or("")
                })),
                "ProjectV2ItemFieldNumberValue" => Some(json!({
                    "kind": "number",
                    "fieldId": field_id,
                    "number": fv.get("number").and_then(Value::as_f64).unwrap_or(0.0)
                })),
                "ProjectV2ItemFieldDateValue" => Some(json!({
                    "kind": "date",
                    "fieldId": field_id,
                    "date": fv.get("date").and_then(Value::as_str).unwrap_or(""),
                    "fieldName": fv.get("field").and_then(|f| f.get("name")).and_then(Value::as_str),
                })),
                _ => None,
            };
            if let Some(v) = mapped {
                field_values_map.insert(field_id.to_owned(), v);
            }
        }
    }

    json!({
        "id": node.get("id").and_then(Value::as_str).unwrap_or(""),
        "itemType": item_type,
        "content": {
            "number": content.get("number").and_then(Value::as_u64),
            "title": content.get("title").and_then(Value::as_str).unwrap_or(""),
            "body": content.get("body").and_then(Value::as_str),
            "url": content.get("url").and_then(Value::as_str),
            "state": content.get("state").and_then(Value::as_str),
            "stateReason": content.get("stateReason").and_then(Value::as_str),
            "isDraft": content.get("isDraft").and_then(Value::as_bool),
            "repository": content.get("repository").and_then(|r| r.get("nameWithOwner")).and_then(Value::as_str),
            "assignees": assignees,
            "labels": labels,
            "parentIssue": null,
            "issueType": null
        },
        "fieldValuesByFieldId": field_values_map,
        "updatedAt": node.get("updatedAt").and_then(Value::as_str).unwrap_or(""),
        "position": position
    })
}

struct ParsedProjectRef {
    owner_type_hint: Option<&'static str>,
    owner: String,
    number: u64,
    host: Option<String>,
    view_number: Option<u64>,
}

fn parse_project_ref_input(input: &str) -> Option<ParsedProjectRef> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
    {
        let (host_raw, path) = rest.split_once('/')?;
        let host = host_raw.to_ascii_lowercase();
        let segs: Vec<&str> = path
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .split('/')
            .filter(|s| !s.is_empty())
            .collect();
        if segs.len() >= 4 && matches!(segs[0], "orgs" | "users") && segs[2] == "projects" {
            let owner_type_hint = if segs[0] == "orgs" {
                Some("organization")
            } else {
                Some("user")
            };
            let owner = segs[1].to_owned();
            let number = segs[3].parse::<u64>().ok()?;
            let view_number = if segs.len() >= 6 && segs[4] == "views" {
                segs[5].parse::<u64>().ok()
            } else {
                None
            };
            let host_opt = if host == "github.com" {
                None
            } else {
                Some(host)
            };
            return Some(ParsedProjectRef {
                owner_type_hint,
                owner,
                number,
                host: host_opt,
                view_number,
            });
        }
        return None;
    }

    let (owner, num_str) = trimmed.split_once('/')?;
    let number = num_str.trim().parse::<u64>().ok()?;
    if !is_valid_github_segment(owner.trim()) || number == 0 {
        return None;
    }
    Some(ParsedProjectRef {
        owner_type_hint: None,
        owner: owner.trim().to_owned(),
        number,
        host: None,
        view_number: None,
    })
}

fn classify_create_pr_error(msg: &str) -> (&'static str, &'static str) {
    let low = msg.to_ascii_lowercase();
    if low.contains("already exists") {
        ("already_exists", "existing_review")
    } else if low.contains("auth") || low.contains("logged in") || low.contains("401") {
        ("auth_required", "auth_required")
    } else if low.contains("not found") || low.contains("404") {
        ("validation", "repository_not_found")
    } else if low.contains("timed out") {
        ("timeout", "create_failed")
    } else {
        ("unknown", "create_failed")
    }
}

fn classify_work_item_error(msg: &str) -> Value {
    let low = msg.to_ascii_lowercase();
    let kind = if low.contains("rate limit") || low.contains("403") {
        "rate_limited"
    } else if low.contains("auth") || low.contains("logged in") || low.contains("401") {
        "auth"
    } else if low.contains("not found on path") {
        "gh_unavailable"
    } else {
        "unknown"
    };
    json!({
        "type": kind,
        "message": msg
    })
}

fn classify_project_error(msg: &str, host: Option<&str>) -> Value {
    let low = msg.to_ascii_lowercase();
    let kind = if low.contains("read:project") || low.contains("project") && low.contains("scope") {
        "scope_missing"
    } else if low.contains("auth") || low.contains("logged in") || low.contains("401") {
        "auth_required"
    } else if low.contains("rate limit") {
        "rate_limited"
    } else if low.contains("could not resolve") || low.contains("not found") {
        "not_found"
    } else {
        "unknown"
    };
    json!({
        "type": kind,
        "message": msg,
        "host": host
    })
}

fn invalid_slug_project_error() -> Value {
    json!({
        "ok": false,
        "error": {
            "type": "validation_error",
            "reason": "invalid_slug",
            "message": "Valid owner and repo are required."
        }
    })
}

fn extract_first_url(text: &str) -> Option<String> {
    for token in text.split_whitespace() {
        if token.starts_with("https://") || token.starts_with("http://") {
            return Some(token.trim_end_matches([',', '.', ')', ']']).to_owned());
        }
    }
    None
}

fn parse_number_from_github_url(url: &str) -> Option<u64> {
    url.trim_end_matches('/')
        .rsplit('/')
        .next()
        .and_then(|seg| seg.parse::<u64>().ok())
}

fn parse_workflow_run_id_from_url(url: &str) -> Option<u64> {
    let (_, after) = url.split_once("/actions/runs/")?;
    after.split('/').next()?.parse::<u64>().ok()
}

fn parse_check_run_id_from_url(url: &str) -> Option<u64> {
    let (_, after) = url.split_once("/job/")?;
    after.split(['/', '?', '#']).next()?.parse::<u64>().ok()
}

fn extract_repo_path(params: &Value) -> Option<String> {
    for key in ["repoPath", "worktreePath", "cwd"] {
        if let Some(s) = params
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_owned());
        }
    }
    if let Some(s) = params
        .get("repo")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with("id:"))
    {
        return Some(s.to_owned());
    }
    None
}

fn extract_slug_field(params: &Value, key: &str) -> Option<GitHubRepoSlug> {
    let obj = params.get(key)?.as_object()?;
    let owner = obj.get("owner")?.as_str()?.trim();
    let repo = obj.get("repo")?.as_str()?.trim();
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    let host = obj
        .get("host")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    Some(GitHubRepoSlug {
        owner: owner.to_owned(),
        repo: repo.to_owned(),
        host,
    })
}

fn extract_top_level_slug(params: &Value) -> Option<GitHubRepoSlug> {
    let owner = params.get("owner")?.as_str()?.trim();
    let repo = params.get("repo")?.as_str()?.trim();
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    let host = params
        .get("host")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    Some(GitHubRepoSlug {
        owner: owner.to_owned(),
        repo: repo.to_owned(),
        host,
    })
}

fn extract_string_vec(params: &Value, key: &str) -> Vec<String> {
    params
        .get(key)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn percent_encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for b in path.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

fn percent_encode_query(val: &str) -> String {
    let mut out = String::with_capacity(val.len());
    for b in val.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

fn decode_github_content_object(val: &Value) -> (String, bool, bool) {
    let size = val.get("size").and_then(Value::as_u64).unwrap_or(0);
    if size > 1_000_000 && val.get("content").and_then(Value::as_str).is_none() {
        return (String::new(), false, true);
    }
    let Some(content_b64) = val.get("content").and_then(Value::as_str) else {
        return (String::new(), false, false);
    };
    let Some(bytes) = decode_base64_loose(content_b64) else {
        return (String::new(), true, false);
    };
    if bytes.contains(&0) {
        return (String::new(), true, false);
    }
    match String::from_utf8(bytes) {
        Ok(text) => (text, false, false),
        Err(_) => (String::new(), true, false),
    }
}

fn decode_base64_loose(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut buf = [0u8; 4];
    let mut buf_len = 0usize;
    let mut pad = 0usize;

    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            buf[buf_len] = 0;
            buf_len += 1;
            pad += 1;
        } else {
            if pad > 0 {
                return None;
            }
            let val = match b {
                b'A'..=b'Z' => b - b'A',
                b'a'..=b'z' => b - b'a' + 26,
                b'0'..=b'9' => b - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => return None,
            };
            buf[buf_len] = val;
            buf_len += 1;
        }
        if buf_len == 4 {
            out.push((buf[0] << 2) | (buf[1] >> 4));
            if pad < 2 {
                out.push((buf[1] << 4) | (buf[2] >> 2));
            }
            if pad == 0 {
                out.push((buf[2] << 6) | buf[3]);
            }
            buf_len = 0;
            pad = 0;
        }
    }
    if buf_len != 0 {
        return None;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_github_slug_handles_https_ssh_git_suffix_and_ghes() {
        assert_eq!(
            parse_github_slug("https://github.com/Harpia-Studio/harpia.git"),
            Some(GitHubRepoSlug {
                owner: "Harpia-Studio".to_owned(),
                repo: "harpia".to_owned(),
                host: None,
            })
        );
        assert_eq!(
            parse_github_slug("https://github.com/Harpia-Studio/harpia/"),
            Some(GitHubRepoSlug {
                owner: "Harpia-Studio".to_owned(),
                repo: "harpia".to_owned(),
                host: None,
            })
        );
        assert_eq!(
            parse_github_slug("git@github.com:Harpia-Studio/harpia.git"),
            Some(GitHubRepoSlug {
                owner: "Harpia-Studio".to_owned(),
                repo: "harpia".to_owned(),
                host: None,
            })
        );
        assert_eq!(
            parse_github_slug("ssh://git@github.com/Harpia-Studio/harpia.git"),
            Some(GitHubRepoSlug {
                owner: "Harpia-Studio".to_owned(),
                repo: "harpia".to_owned(),
                host: None,
            })
        );
        assert_eq!(
            parse_github_slug("git@github.enterprise.corp:acme/platform.git"),
            Some(GitHubRepoSlug {
                owner: "acme".to_owned(),
                repo: "platform".to_owned(),
                host: Some("github.enterprise.corp".to_owned()),
            })
        );
        assert_eq!(
            parse_github_slug("https://acme.ghe.com/team/service"),
            Some(GitHubRepoSlug {
                owner: "team".to_owned(),
                repo: "service".to_owned(),
                host: Some("acme.ghe.com".to_owned()),
            })
        );
    }

    #[test]
    fn parse_github_slug_rejects_non_github_and_malformed_urls() {
        assert!(parse_github_slug("https://gitlab.com/org/repo.git").is_none());
        assert!(parse_github_slug("git@bitbucket.org:org/repo.git").is_none());
        assert!(parse_github_slug("https://evil.com?x=github.com/o/r").is_none());
        assert!(parse_github_slug("https://github.com/org/../repo").is_none());
        assert!(parse_github_slug("https://github.com/only-owner").is_none());
        assert!(parse_github_slug("https://github.com/a/b/c").is_none());
        assert!(parse_github_slug("").is_none());
    }

    #[test]
    fn normalize_pr_and_checks_matches_ui_contract() {
        let slug = GitHubRepoSlug {
            owner: "Harpia-Studio".to_owned(),
            repo: "harpia".to_owned(),
            host: None,
        };
        let raw = json!({
            "number": 42,
            "title": "Add GitHub CLI bridge",
            "state": "OPEN",
            "isDraft": true,
            "url": "https://github.com/Harpia-Studio/harpia/pull/42",
            "updatedAt": "2026-12-11T10:00:00Z",
            "mergeable": "MERGEABLE",
            "reviewDecision": "APPROVED",
            "autoMergeRequest": { "enabledAt": "2026-12-11T10:01:00Z" },
            "mergeStateStatus": "CLEAN",
            "headRefName": "feat/github-cli",
            "baseRefName": "main",
            "headRefOid": "abcdef1234567890",
            "statusCheckRollup": [
                { "name": "cargo test", "status": "COMPLETED", "conclusion": "SUCCESS" },
                { "name": "clippy", "status": "COMPLETED", "conclusion": "FAILURE" }
            ]
        });

        let pr = normalize_pr_info(&raw, &slug);
        assert_eq!(pr.get("number").and_then(Value::as_u64), Some(42));
        assert_eq!(pr.get("state").and_then(Value::as_str), Some("draft"));
        assert_eq!(
            pr.get("checksStatus").and_then(Value::as_str),
            Some("failure")
        );
        assert_eq!(
            pr.get("autoMergeEnabled").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            pr.get("checksSummary")
                .and_then(|s| s.get("passed"))
                .and_then(Value::as_u64),
            Some(1)
        );
        assert_eq!(
            pr.get("checksSummary")
                .and_then(|s| s.get("failed"))
                .and_then(Value::as_u64),
            Some(1)
        );
        assert_eq!(
            pr.get("failingCheckNames")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .and_then(Value::as_str),
            Some("clippy")
        );
    }

    #[test]
    fn parse_gh_auth_status_extracts_accounts_and_scopes() {
        let sample = "\
github.com
  ✓ Logged in to github.com account jpster (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token scopes: 'gist', 'read:org', 'repo'
";
        let accounts = parse_gh_auth_status(sample);
        assert_eq!(accounts.len(), 1);
        let first = &accounts[0];
        assert_eq!(
            first.get("host").and_then(Value::as_str),
            Some("github.com")
        );
        assert_eq!(first.get("user").and_then(Value::as_str), Some("jpster"));
        assert_eq!(first.get("active").and_then(Value::as_bool), Some(true));
        assert_eq!(first.get("source").and_then(Value::as_str), Some("keyring"));
        assert_eq!(
            first.get("scopes").and_then(Value::as_array).map(Vec::len),
            Some(3)
        );
    }

    #[test]
    fn decode_base64_loose_handles_github_line_wrapped_payloads() {
        let decoded = decode_base64_loose("SGVsbG8s\nIEhhcnBpYSE=\n");
        assert_eq!(decoded, Some(b"Hello, Harpia!".to_vec()));
        assert!(decode_base64_loose("not!valid!b64").is_none());
    }
}
