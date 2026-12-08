use std::path::Path;

use harpia_protocol::{ForgeProvider, HostedReviewInfo};

use crate::git::GitEngine;

fn is_valid_hostname(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if host.starts_with('[') && host.ends_with(']') {
        let inner = &host[1..host.len() - 1];
        return !inner.is_empty()
            && inner
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.');
    }
    host.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        && !host.starts_with('.')
        && !host.ends_with('.')
        && !host.contains("..")
}

fn split_authority_host_port(authority: &str) -> Option<(String, Option<u16>)> {
    if authority.is_empty()
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('/')
        || authority.chars().any(char::is_whitespace)
    {
        return None;
    }
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    if let Some(rest) = host_port.strip_prefix('[') {
        let (addr, after) = rest.split_once(']')?;
        let bracketed = format!("[{addr}]");
        if !is_valid_hostname(&bracketed) {
            return None;
        }
        let port = if after.is_empty() {
            None
        } else {
            let p = after.strip_prefix(':')?.parse::<u16>().ok()?;
            Some(p)
        };
        return Some((bracketed.to_ascii_lowercase(), port));
    }
    let (host, port) = match host_port.split_once(':') {
        Some((h, p)) => (h, Some(p.parse::<u16>().ok()?)),
        None => (host_port, None),
    };
    let lower = host.to_ascii_lowercase();
    if !is_valid_hostname(&lower) {
        return None;
    }
    Some((lower, port))
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

/// Parses a Git remote URL (SSH `git@host:owner/repo.git`, `ssh://`, or `https://`) into
/// a strictly validated `HostedReviewInfo` across GitHub, GitLab, Bitbucket, Azure DevOps, and Gitea.
pub fn parse_remote_to_hosted_review(
    remote_url: &str,
    branch: Option<&str>,
) -> Option<HostedReviewInfo> {
    let trimmed = remote_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }

    let (host_lower, port, path_part, redacted_remote_url) = if let Some((scheme, rest)) = trimmed
        .strip_prefix("https://")
        .map(|r| ("https://", r))
        .or_else(|| trimmed.strip_prefix("http://").map(|r| ("http://", r)))
        .or_else(|| trimmed.strip_prefix("ssh://").map(|r| ("ssh://", r)))
    {
        let (authority, path) = rest.split_once('/')?;
        let (host, port) = split_authority_host_port(authority)?;
        let safe_authority = match port {
            Some(p) => format!("{host}:{p}"),
            None => host.clone(),
        };
        let safe_remote = format!("{scheme}{safe_authority}/{path}");
        (host, port, path, safe_remote)
    } else if let Some((user_part, after_at)) = trimmed.split_once('@') {
        if user_part.is_empty()
            || user_part
                .chars()
                .any(|c| matches!(c, '/' | ':' | '\\') || c.is_whitespace())
        {
            return None;
        }
        let (host_raw, path) = after_at.split_once(':')?;
        let (host, port) = split_authority_host_port(host_raw)?;
        let safe_remote = format!("{host}:{path}");
        (host, port, path, safe_remote)
    } else {
        return None;
    };

    let clean_path = path_part
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_matches('/')
        .strip_suffix(".git")
        .unwrap_or(
            path_part
                .split(['?', '#'])
                .next()
                .unwrap_or("")
                .trim_matches('/'),
        );
    let segments: Vec<&str> = clean_path.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() < 2
        || segments
            .iter()
            .any(|s| *s == "." || *s == ".." || s.chars().any(char::is_whitespace))
    {
        return None;
    }

    let provider = classify_forge_host(&host_lower, clean_path);
    let host_with_port = match port {
        Some(p) if p != 443 && p != 22 => format!("{host_lower}:{p}"),
        _ => host_lower.clone(),
    };

    let (owner, repo, web_url) = match provider {
        ForgeProvider::AzureDevops => {
            if host_lower == "ssh.dev.azure.com" && segments.len() >= 4 && segments[0] == "v3" {
                let owner = format!("{}/{}", segments[1], segments[2]);
                let repo = segments[3].to_owned();
                let url = format!("https://dev.azure.com/{owner}/_git/{repo}");
                (owner, repo, url)
            } else if segments.len() >= 4 && segments[2] == "_git" {
                let owner = format!("{}/{}", segments[0], segments[1]);
                let repo = segments[3].to_owned();
                let url = format!("https://{host_with_port}/{owner}/_git/{repo}");
                (owner, repo, url)
            } else if segments.len() >= 3 && segments[1] == "_git" {
                let owner = segments[0].to_owned();
                let repo = segments[2].to_owned();
                let url = format!("https://{host_with_port}/{owner}/_git/{repo}");
                (owner, repo, url)
            } else {
                let owner = segments[..segments.len() - 1].join("/");
                let repo = segments[segments.len() - 1].to_owned();
                let url = format!("https://{host_with_port}/{owner}/_git/{repo}");
                (owner, repo, url)
            }
        }
        _ => {
            let owner = segments[..segments.len() - 1].join("/");
            let repo = segments[segments.len() - 1].to_owned();
            let url = format!("https://{host_with_port}/{owner}/{repo}");
            (owner, repo, url)
        }
    };

    let create_review_url = branch.filter(|b| !b.is_empty()).map(|b| {
        let encoded_branch = percent_encode_component(b);
        match provider {
            ForgeProvider::Github => format!("{web_url}/compare/{encoded_branch}?expand=1"),
            ForgeProvider::Gitlab => {
                format!(
                    "{web_url}/-/merge_requests/new?merge_request[source_branch]={encoded_branch}"
                )
            }
            ForgeProvider::Bitbucket => {
                format!("{web_url}/pull-requests/new?source={encoded_branch}")
            }
            ForgeProvider::AzureDevops => {
                format!("{web_url}/pullrequestcreate?sourceRef={encoded_branch}")
            }
            ForgeProvider::Gitea | ForgeProvider::Unknown => {
                format!("{web_url}/compare/{encoded_branch}")
            }
        }
    });

    Some(HostedReviewInfo {
        provider,
        host: host_lower,
        owner,
        repo,
        branch: branch.map(ToOwned::to_owned),
        remote_url: redacted_remote_url,
        web_url,
        create_review_url,
    })
}

fn classify_forge_host(host_lower: &str, path: &str) -> ForgeProvider {
    let labels: Vec<&str> = host_lower.split('.').collect();
    if host_lower == "github.com" || labels.contains(&"github") {
        ForgeProvider::Github
    } else if host_lower == "gitlab.com" || labels.contains(&"gitlab") {
        ForgeProvider::Gitlab
    } else if host_lower == "bitbucket.org" || labels.contains(&"bitbucket") {
        ForgeProvider::Bitbucket
    } else if host_lower == "dev.azure.com"
        || host_lower == "ssh.dev.azure.com"
        || host_lower.ends_with(".visualstudio.com")
        || path.contains("/_git/")
    {
        ForgeProvider::AzureDevops
    } else if labels.contains(&"gitea")
        || labels.contains(&"forgejo")
        || host_lower == "codeberg.org"
    {
        ForgeProvider::Gitea
    } else {
        ForgeProvider::Unknown
    }
}

/// Detects the `origin` remote of a Git worktree through `GitEngine` (respecting scheduler limits).
pub fn detect_hosted_review_for_worktree(
    git: &GitEngine,
    worktree_path: &Path,
    branch: Option<&str>,
) -> Option<HostedReviewInfo> {
    let remote = git.remote_origin_url(worktree_path)?;
    parse_remote_to_hosted_review(&remote, branch)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_five_forges_and_blocks_spoofed_hosts_and_encodes_branch() {
        let gh = parse_remote_to_hosted_review(
            "git@github.com:Harpia-Studio/harpia.git",
            Some("feat/#123&x"),
        );
        assert!(gh.is_some());
        if let Some(info) = gh {
            assert_eq!(info.provider, ForgeProvider::Github);
            assert_eq!(info.owner, "Harpia-Studio");
            assert_eq!(info.repo, "harpia");
            assert_eq!(
                info.create_review_url.as_deref(),
                Some("https://github.com/Harpia-Studio/harpia/compare/feat/%23123%26x?expand=1")
            );
        }

        // Spoofed/malformed remotes and traversal segments MUST be rejected (None)
        assert!(parse_remote_to_hosted_review("https://evil.com?x=github.com/o/r", None).is_none());
        assert!(parse_remote_to_hosted_review("https://evil.com#github.com/o/r", None).is_none());
        assert!(parse_remote_to_hosted_review("https:///org/repo", None).is_none());
        assert!(parse_remote_to_hosted_review("git@:org/repo", None).is_none());
        assert!(
            parse_remote_to_hosted_review("git://user@github.com:9418/org/repo", None).is_none()
        );
        assert!(
            parse_remote_to_hosted_review("file:///tmp/user@github.com:org/repo", None).is_none()
        );
        assert!(parse_remote_to_hosted_review("https://github.com/org/../repo", None).is_none());

        // Embedded PAT/userinfo must be redacted from remote_url
        let with_pat = parse_remote_to_hosted_review(
            "https://alice:ghp_secret123@github.com/Harpia-Studio/harpia.git",
            Some("main"),
        );
        assert!(with_pat.is_some_and(|i| {
            !i.remote_url.contains("ghp_secret123")
                && !i.remote_url.contains("alice")
                && i.remote_url == "https://github.com/Harpia-Studio/harpia.git"
        }));

        let gl = parse_remote_to_hosted_review("https://gitlab.com/org/sub/app.git", Some("fix/1"));
        assert!(gl.is_some_and(|i| i.provider == ForgeProvider::Gitlab && i.owner == "org/sub"));

        let bb = parse_remote_to_hosted_review("git@bitbucket.org:team/service.git", Some("main"));
        assert!(bb.is_some_and(|i| i.provider == ForgeProvider::Bitbucket));

        // Azure DevOps HTTPS, SSH v3, and 3-segment visualstudio.com
        let ado = parse_remote_to_hosted_review(
            "https://dev.azure.com/myorg/myproj/_git/myrepo",
            Some("feat/x"),
        );
        assert!(
            ado.is_some_and(|i| i.provider == ForgeProvider::AzureDevops && i.repo == "myrepo")
        );
        let ado_ssh = parse_remote_to_hosted_review(
            "git@ssh.dev.azure.com:v3/myorg/myproj/myrepo",
            Some("feat/x"),
        );
        assert!(ado_ssh.is_some_and(|i| {
            i.provider == ForgeProvider::AzureDevops
                && i.web_url == "https://dev.azure.com/myorg/myproj/_git/myrepo"
        }));
        let ado_vs = parse_remote_to_hosted_review(
            "https://myorg.visualstudio.com/myproj/_git/myrepo",
            Some("main"),
        );
        assert!(ado_vs.is_some_and(|i| {
            i.provider == ForgeProvider::AzureDevops
                && i.web_url == "https://myorg.visualstudio.com/myproj/_git/myrepo"
        }));

        let gt = parse_remote_to_hosted_review("https://codeberg.org/alice/demo.git", Some("dev"));
        assert!(gt.is_some_and(|i| i.provider == ForgeProvider::Gitea));
    }
}
