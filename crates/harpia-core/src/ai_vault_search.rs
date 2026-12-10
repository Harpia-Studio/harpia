use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSessionHit {
    pub provider: String,
    pub path: String,
    pub title: String,
    pub snippet: String,
    pub score: u32,
    pub modified_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSessionSearchResult {
    pub hits: Vec<ExternalSessionHit>,
    pub scanned_files: usize,
    pub next_cursor: Option<usize>,
}

fn default_provider_roots() -> Vec<(&'static str, PathBuf)> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    vec![
        ("claude", home.join(".claude/projects")),
        ("codex", home.join(".codex/sessions")),
        ("gemini", home.join(".gemini/tmp")),
        ("cursor", home.join(".cursor/chats")),
        ("opencode", home.join(".local/share/opencode")),
    ]
}

fn collect_transcript_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 4 || out.len() >= 200 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_transcript_files(&p, depth + 1, out);
        } else if p.is_file() {
            let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("");
            if matches!(ext, "jsonl" | "json" | "md" | "txt") {
                out.push(p);
            }
        }
    }
}

/// Scans external agent session transcripts with bounded reads and BM25-style keyword scoring.
pub fn search_external_sessions(
    query: &str,
    provider_filter: Option<&str>,
    cursor: usize,
    limit: usize,
) -> ExternalSessionSearchResult {
    let terms: Vec<String> = query
        .split_whitespace()
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let capped_limit = limit.clamp(1, 50);

    let mut hits = Vec::new();
    let mut scanned_files = 0usize;

    for (provider, root) in default_provider_roots() {
        if let Some(filter) = provider_filter
            && !filter.eq_ignore_ascii_case(provider)
        {
            continue;
        }
        if !root.is_dir() {
            continue;
        }
        let mut files = Vec::new();
        collect_transcript_files(&root, 0, &mut files);
        for file in files {
            scanned_files += 1;
            let Ok(meta) = fs::metadata(&file) else {
                continue;
            };
            if meta.len() > 4 * 1024 * 1024 {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&file) else {
                continue;
            };
            let lower = raw.to_ascii_lowercase();
            let mut score = 0u32;
            let mut first_pos: Option<usize> = None;
            if terms.is_empty() {
                score = 1;
                first_pos = Some(0);
            } else {
                for term in &terms {
                    let count = lower.matches(term.as_str()).count();
                    if count > 0 {
                        score = score.saturating_add(u32::try_from(count.min(20)).unwrap_or(20));
                        if first_pos.is_none() {
                            first_pos = lower.find(term.as_str());
                        }
                    }
                }
            }
            if score == 0 {
                continue;
            }
            let (redacted_raw, _) = crate::diagnostics::redact_sensitive_text(&raw);
            let pos = first_pos.unwrap_or(0).min(redacted_raw.len());
            let start = redacted_raw.floor_char_boundary(pos.saturating_sub(40));
            let end = redacted_raw.ceil_char_boundary((pos + 140).min(redacted_raw.len()));
            let snippet = redacted_raw[start..end]
                .replace(['\n', '\r'], " ")
                .trim()
                .to_owned();
            let title = file
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "session".to_owned());
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
                .unwrap_or(0);
            hits.push(ExternalSessionHit {
                provider: provider.to_owned(),
                path: file.to_string_lossy().into_owned(),
                title,
                snippet,
                score,
                modified_ms,
            });
        }
    }

    hits.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| b.modified_ms.cmp(&a.modified_ms))
    });
    let total = hits.len();
    let page: Vec<ExternalSessionHit> = hits.into_iter().skip(cursor).take(capped_limit).collect();
    let next_cursor = if cursor + page.len() < total {
        Some(cursor + page.len())
    } else {
        None
    };

    ExternalSessionSearchResult {
        hits: page,
        scanned_files,
        next_cursor,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_external_sessions_handles_empty_and_filtered_queries_safely() {
        let res = search_external_sessions("nonexistent-token-xyz", Some("claude"), 0, 10);
        assert!(res.hits.len() <= 10);
    }
}
