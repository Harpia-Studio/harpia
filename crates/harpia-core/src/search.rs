use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use grep_regex::RegexMatcherBuilder;
use grep_searcher::{BinaryDetection, SearcherBuilder, sinks::UTF8};
use harpia_protocol::{SearchMatch, SearchResult};
use ignore::WalkBuilder;
use thiserror::Error;

const DEFAULT_MAX_RESULTS: usize = 200;
const HARD_MAX_RESULTS: usize = 2_000;
const DEFAULT_TIMEOUT_MS: u64 = 5_000;
const MAX_LINE_PREVIEW_CHARS: usize = 400;

#[derive(Debug, Error)]
pub enum SearchError {
    #[error("search query cannot be empty")]
    EmptyQuery,
    #[error("invalid search pattern: {0}")]
    InvalidPattern(String),
}

pub struct SearchOptions {
    pub case_sensitive: bool,
    pub regex: bool,
    pub max_results: usize,
    pub timeout: Duration,
    /// Additional authorized canonical roots (e.g., TaskFolder symlinked member repos).
    /// Any symlink resolving outside `[root] + extra_allowed_roots` is strictly skipped.
    pub extra_allowed_roots: Vec<PathBuf>,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            case_sensitive: false,
            regex: false,
            max_results: DEFAULT_MAX_RESULTS,
            timeout: Duration::from_millis(DEFAULT_TIMEOUT_MS),
            extra_allowed_roots: Vec::new(),
        }
    }
}

/// Native Rust Ripgrep-backed search (`ignore` + `grep-regex` + `grep-searcher`) with
/// `.gitignore` filtering, symlink containment (blocking symlink escapes outside authorized roots),
/// binary skipping, accurate `max_results` truncation, and hard timeout cutoff.
pub fn search_workspace(
    root: &Path,
    query: &str,
    opts: SearchOptions,
) -> Result<SearchResult, SearchError> {
    if query.is_empty() {
        return Err(SearchError::EmptyQuery);
    }

    let started = Instant::now();
    let max_results = opts.max_results.clamp(1, HARD_MAX_RESULTS);
    let pattern = if opts.regex {
        query.to_owned()
    } else {
        regex_escape(query)
    };

    let matcher = RegexMatcherBuilder::new()
        .case_insensitive(!opts.case_sensitive)
        .build(&pattern)
        .map_err(|err| SearchError::InvalidPattern(err.to_string()))?;

    let mut searcher = SearcherBuilder::new()
        .binary_detection(BinaryDetection::quit(b'\x00'))
        .line_number(true)
        .build();

    let mut allowed_roots: Vec<PathBuf> = Vec::with_capacity(1 + opts.extra_allowed_roots.len());
    if let Ok(canon_root) = std::fs::canonicalize(root) {
        allowed_roots.push(canon_root);
    }
    for extra in &opts.extra_allowed_roots {
        if let Ok(canon) = std::fs::canonicalize(extra) {
            allowed_roots.push(canon);
        }
    }

    let follow_links = !opts.extra_allowed_roots.is_empty();
    let walk_root: &Path = if !follow_links {
        allowed_roots.first().map(PathBuf::as_path).unwrap_or(root)
    } else {
        root
    };
    let walker = WalkBuilder::new(walk_root)
        .hidden(false)
        .follow_links(follow_links)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            name != ".git"
                && !name.starts_with(".harpia-trash-")
                && !name.starts_with(".orca-trash-")
        })
        .build();

    let mut matches = Vec::new();
    let mut truncated = false;
    let mut timed_out = false;
    let mut entries_checked: usize = 0;

    for entry_res in walker {
        entries_checked = entries_checked.wrapping_add(1);
        if (entries_checked & 63) == 1 && started.elapsed() >= opts.timeout {
            timed_out = true;
            break;
        }
        let Ok(entry) = entry_res else {
            continue;
        };
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }

        let path = entry.path();
        // Verify canonical path stays within authorized roots (prevents symlink escape).
        // When follow_links is false and we walk from canon_root, non-symlink regular files
        // cannot escape canon_root, saving ~99% of per-file canonicalize() syscalls.
        if follow_links || entry.path_is_symlink() || allowed_roots.is_empty() {
            let Ok(canon_file) = std::fs::canonicalize(path) else {
                continue;
            };
            if !allowed_roots
                .iter()
                .any(|allowed| canon_file.starts_with(allowed))
            {
                continue;
            }
        }

        let rel = path
            .strip_prefix(walk_root)
            .or_else(|_| path.strip_prefix(root))
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/");

        let mut lines_checked: usize = 0;
        let _ = searcher.search_path(
            &matcher,
            path,
            UTF8(|line_num, line| {
                lines_checked = lines_checked.wrapping_add(1);
                if (lines_checked & 63) == 1 && started.elapsed() >= opts.timeout {
                    timed_out = true;
                    return Ok(false);
                }
                if matches.len() >= max_results {
                    truncated = true;
                    return Ok(false);
                }
                let trimmed = line.trim_end_matches(['\r', '\n']);
                let preview: String = trimmed.chars().take(MAX_LINE_PREVIEW_CHARS).collect();
                matches.push(SearchMatch {
                    relative_path: rel.clone(),
                    line_number: line_num,
                    line_text: preview,
                });
                Ok(true)
            }),
        );

        if truncated || timed_out {
            break;
        }
    }

    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    Ok(SearchResult {
        matches,
        truncated,
        timed_out,
        elapsed_ms,
    })
}

fn regex_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        if matches!(
            ch,
            '\\' | '.' | '+' | '*' | '?' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn ripgrep_search_respects_gitignore_skips_binary_blocks_symlink_escape_and_reports_truncation()
    {
        let base = std::env::temp_dir().join(format!("harpia-rg-{}", uuid::Uuid::new_v4()));
        let ws = base.join("ws");
        let outside = base.join("outside-secret");
        let _ = fs::create_dir_all(ws.join(".git"));
        let _ = fs::create_dir_all(ws.join("src"));
        let _ = fs::create_dir_all(&outside);
        let _ = fs::write(outside.join("leak.txt"), "needle_secret_outside\n");
        let _ = fs::write(ws.join(".gitignore"), "ignored.txt\n");
        let _ = fs::write(ws.join("ignored.txt"), "needle should be ignored\n");
        let _ = fs::write(
            ws.join("src/a.rs"),
            "fn needle_one() {}\nfn needle_two() {}\n",
        );
        let _ = fs::write(ws.join("src/b.rs"), "const NEEDLE_THREE: u32 = 3;\n");
        let _ = fs::write(ws.join("src/bin.dat"), b"needle\x00binary\x00payload");
        #[cfg(unix)]
        let _ = std::os::unix::fs::symlink(&outside, ws.join("escaped-link"));

        let res2 = search_workspace(
            &ws,
            "needle",
            SearchOptions {
                case_sensitive: false,
                regex: false,
                max_results: 2,
                timeout: Duration::from_secs(5),
                extra_allowed_roots: Vec::new(),
            },
        );
        assert!(res2.is_ok());
        if let Ok(r) = res2 {
            assert_eq!(r.matches.len(), 2);
            assert!(r.truncated);
            assert!(!r.timed_out);
            assert!(r.matches.iter().all(|m| m.relative_path != "ignored.txt"));
            assert!(r.matches.iter().all(|m| m.relative_path != "src/bin.dat"));
            assert!(
                r.matches
                    .iter()
                    .all(|m| !m.relative_path.contains("escaped-link"))
            );
        }

        // Exact match count (3 matches, max_results=3) -> truncated = false, outside symlink still blocked
        let res3 = search_workspace(
            &ws,
            "needle",
            SearchOptions {
                case_sensitive: false,
                regex: false,
                max_results: 3,
                timeout: Duration::from_secs(5),
                extra_allowed_roots: Vec::new(),
            },
        );
        assert!(res3.is_ok_and(|r| r.matches.len() == 3 && !r.truncated));

        // Case-sensitive search skips uppercase NEEDLE_THREE
        let res_cs = search_workspace(
            &ws,
            "needle",
            SearchOptions {
                case_sensitive: true,
                regex: false,
                max_results: 10,
                timeout: Duration::from_secs(5),
                extra_allowed_roots: Vec::new(),
            },
        );
        assert!(res_cs.is_ok_and(|r| r.matches.len() == 2));

        // Invalid regex returns InvalidPattern
        assert!(matches!(
            search_workspace(
                &ws,
                "[unclosed",
                SearchOptions {
                    regex: true,
                    ..SearchOptions::default()
                }
            ),
            Err(SearchError::InvalidPattern(_))
        ));

        assert!(matches!(
            search_workspace(&ws, "", SearchOptions::default()),
            Err(SearchError::EmptyQuery)
        ));

        let _ = fs::remove_dir_all(&base);
    }
}
