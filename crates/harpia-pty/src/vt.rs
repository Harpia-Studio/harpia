use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

const DEFAULT_MAX_SCROLLBACK_BYTES: usize = 2 * 1024 * 1024;
const MAX_DISK_LOG_BYTES: u64 = 4 * 1024 * 1024;
const MAX_OSC_PAYLOAD_BYTES: usize = 4096;
const MAX_ADVERTISED_URLS: usize = 16;

/// Streaming VT/OSC scanner that extracts OSC 7 (CWD), OSC 0/2 (title), OSC 133/777
/// (prompt-ready barrier), and complete advertised localhost URLs from raw PTY output.
#[derive(Debug, Default)]
pub struct TerminalMetadataScanner {
    osc_state: OscParseState,
    osc_buf: Vec<u8>,
    pending_line: String,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub prompt_ready: bool,
    pub advertised_urls: Vec<String>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum OscParseState {
    #[default]
    Ground,
    Escape,
    InOsc,
    OscEsc,
}

impl TerminalMetadataScanner {
    pub fn feed(&mut self, bytes: &[u8]) {
        for &b in bytes {
            match self.osc_state {
                OscParseState::Ground => {
                    if b == 0x1b {
                        self.osc_state = OscParseState::Escape;
                    }
                }
                OscParseState::Escape => {
                    if b == b']' {
                        self.osc_buf.clear();
                        self.osc_state = OscParseState::InOsc;
                    } else {
                        self.osc_state = OscParseState::Ground;
                    }
                }
                OscParseState::InOsc => {
                    if b == 0x07 {
                        self.finish_osc();
                        self.osc_state = OscParseState::Ground;
                    } else if b == 0x1b {
                        self.osc_state = OscParseState::OscEsc;
                    } else if self.osc_buf.len() < MAX_OSC_PAYLOAD_BYTES {
                        self.osc_buf.push(b);
                    }
                }
                OscParseState::OscEsc => {
                    if b == b'\\' {
                        self.finish_osc();
                    }
                    self.osc_state = OscParseState::Ground;
                }
            }
        }

        // Scan completed whitespace/newline-delimited tokens BEFORE trimming so URLs in large
        // chunks are never dropped and partial URLs split across chunks are completed cleanly.
        let stripped = strip_ansi_sequences(&String::from_utf8_lossy(bytes));
        self.pending_line.push_str(&stripped);

        if let Some((idx, ch)) = self
            .pending_line
            .char_indices()
            .rev()
            .find(|(_, c)| c.is_whitespace())
        {
            let split_end = idx + ch.len_utf8();
            let completed = self.pending_line[..split_end].to_owned();
            self.pending_line.drain(..split_end);
            for url in extract_localhost_urls(&completed) {
                if !self.advertised_urls.contains(&url) {
                    if self.advertised_urls.len() >= MAX_ADVERTISED_URLS {
                        self.advertised_urls.remove(0);
                    }
                    self.advertised_urls.push(url);
                }
            }
        }

        if self.pending_line.len() > 1024 {
            let drain_to = self.pending_line.len() - 512;
            let safe_idx = self.pending_line.ceil_char_boundary(drain_to);
            self.pending_line.drain(..safe_idx);
        }
    }

    fn finish_osc(&mut self) {
        let Ok(text) = std::str::from_utf8(&self.osc_buf) else {
            self.osc_buf.clear();
            return;
        };
        if let Some((code, body)) = text.split_once(';') {
            match code {
                "0" | "2" => {
                    let trimmed = body.trim();
                    if !trimmed.is_empty() {
                        self.title = Some(trimmed.chars().take(120).collect());
                    }
                }
                "7" => {
                    if let Some(decoded) = parse_osc7_file_uri(body) {
                        self.cwd = Some(decoded);
                    }
                }
                "133" if body.starts_with('A') || body.starts_with('B') => {
                    self.prompt_ready = true;
                }
                "777" if body.starts_with("harpia-ready") || body.starts_with("ready") => {
                    self.prompt_ready = true;
                }
                _ => {}
            }
        }
        self.osc_buf.clear();
    }
}

fn parse_osc7_file_uri(uri: &str) -> Option<String> {
    let rest = uri.trim().strip_prefix("file://")?;
    let slash_idx = rest.find('/')?;
    let raw_path = &rest[slash_idx..];
    Some(percent_decode(raw_path))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3])
            && let Ok(val) = u8::from_str_radix(hex, 16)
        {
            out.push(val);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Extracts `http(s)://localhost:<port>...` and `http(s)://127.0.0.1:<port>...` URLs.
pub fn extract_localhost_urls(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    for token in text.split_whitespace() {
        let cleaned = token.trim_matches(|c: char| {
            matches!(
                c,
                '"' | '\'' | '(' | ')' | '[' | ']' | '<' | '>' | ',' | ';'
            )
        });
        let lower = cleaned.to_ascii_lowercase();
        let is_local = lower.starts_with("http://localhost:")
            || lower.starts_with("https://localhost:")
            || lower.starts_with("http://127.0.0.1:")
            || lower.starts_with("https://127.0.0.1:")
            || lower.starts_with("http://[::1]:")
            || lower.starts_with("https://[::1]:");
        if is_local && cleaned.len() <= 256 && !found.iter().any(|u| u == cleaned) {
            found.push(cleaned.to_owned());
        }
    }
    found
}

/// Strips ANSI CSI, OSC, and G0/G1 charset designation (`ESC ( B`, `ESC ) 0`) escape sequences.
pub fn strip_ansi_sequences(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\x1b' {
            out.push(ch);
            continue;
        }
        match chars.peek().copied() {
            Some('[') => {
                chars.next();
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            Some(']') => {
                chars.next();
                let mut osc_len = 0usize;
                while let Some(c) = chars.next() {
                    osc_len += 1;
                    if c == '\x07' || osc_len > MAX_OSC_PAYLOAD_BYTES {
                        break;
                    }
                    if c == '\x1b' && chars.peek().copied() == Some('\\') {
                        chars.next();
                        break;
                    }
                }
            }
            Some('(' | ')' | '*' | '+') => {
                // Charset designation sequence: `ESC ( B` consumes 2 bytes after ESC.
                chars.next();
                let _ = chars.next();
            }
            Some(_) => {
                chars.next();
            }
            None => {}
        }
    }
    out
}

/// Advances past any leading UTF-8 continuation bytes (`0b10xx_xxxx`) so byte-slicing
/// a ring buffer never emits bogus `\u{FFFD}` replacement characters at the start.
fn skip_utf8_continuation_prefix(bytes: &[u8]) -> &[u8] {
    let mut start = 0usize;
    while start < bytes.len() && (bytes[start] & 0xC0) == 0x80 {
        start += 1;
    }
    &bytes[start..]
}

/// Bounded in-memory scrollback ring with capped disk persistence for cold restore.
pub struct ScrollbackHistory {
    ring: VecDeque<u8>,
    max_bytes: usize,
    total_bytes: u64,
    disk_bytes_written: u64,
    log_path: Option<PathBuf>,
    log_file: Option<fs::File>,
}

impl ScrollbackHistory {
    pub fn new(max_bytes: usize, log_path: Option<PathBuf>) -> Self {
        let max_bytes = max_bytes.clamp(4096, DEFAULT_MAX_SCROLLBACK_BYTES * 4);
        let mut ring = VecDeque::new();
        let mut total_bytes = 0u64;
        let mut disk_bytes_written = 0u64;
        if let Some(ref p) = log_path {
            if let Some(parent) = p.parent() {
                let _ = fs::create_dir_all(parent);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
                }
            }
            let is_safe_existing = fs::symlink_metadata(p)
                .map(|m| !m.file_type().is_symlink() && m.file_type().is_file())
                .unwrap_or(false);
            if is_safe_existing && let Ok(existing) = fs::read(p) {
                let len_u64 = u64::try_from(existing.len()).unwrap_or(u64::MAX);
                total_bytes = len_u64;
                disk_bytes_written = len_u64;
                let start = existing.len().saturating_sub(max_bytes);
                ring.extend(&existing[start..]);
            }
        }
        Self {
            ring,
            max_bytes,
            total_bytes,
            disk_bytes_written,
            log_path,
            log_file: None,
        }
    }

    pub fn append(&mut self, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        let chunk_u64 = u64::try_from(data.len()).unwrap_or(u64::MAX);
        self.total_bytes = self.total_bytes.saturating_add(chunk_u64);

        if data.len() >= self.max_bytes {
            self.ring.clear();
            self.ring.extend(&data[data.len() - self.max_bytes..]);
        } else {
            let overflow = (self.ring.len() + data.len()).saturating_sub(self.max_bytes);
            if overflow > 0 {
                self.ring.drain(..overflow);
            }
            self.ring.extend(data);
        }

        if let Some(ref p) = self.log_path
            && self.disk_bytes_written < MAX_DISK_LOG_BYTES
        {
            if self.log_file.is_none() {
                let is_symlink = fs::symlink_metadata(p)
                    .map(|m| m.file_type().is_symlink())
                    .unwrap_or(false);
                if !is_symlink {
                    let mut opts = OpenOptions::new();
                    opts.create(true).append(true);
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::OpenOptionsExt;
                        opts.mode(0o600);
                    }
                    self.log_file = opts.open(p).ok();
                }
            }
            if let Some(ref mut f) = self.log_file {
                if f.write_all(data).is_ok() {
                    self.disk_bytes_written = self.disk_bytes_written.saturating_add(chunk_u64);
                } else {
                    self.log_file = None;
                }
            }
        }
    }

    pub fn clear(&mut self) {
        self.ring.clear();
        self.disk_bytes_written = 0;
        self.log_file = None;
        if let Some(ref p) = self.log_path {
            let is_symlink = fs::symlink_metadata(p)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false);
            if !is_symlink {
                let mut opts = OpenOptions::new();
                opts.write(true).truncate(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    opts.mode(0o600);
                }
                let _ = opts.open(p);
            }
        }
    }

    pub fn remove_disk_log(&mut self) {
        self.log_file = None;
        if let Some(p) = self.log_path.take() {
            let _ = fs::remove_file(p);
        }
    }

    pub fn total_bytes(&self) -> u64 {
        self.total_bytes
    }

    pub fn tail_bytes(&self, max_bytes: usize) -> Vec<u8> {
        let take = max_bytes.min(self.ring.len());
        let skip = self.ring.len().saturating_sub(take);
        self.ring.iter().skip(skip).copied().collect()
    }

    /// Reads exact new bytes starting from stream byte cursor `offset_bytes` (capped at `max_bytes`),
    /// returning `(text, next_offset_bytes)` with leading and trailing UTF-8 boundary alignment
    /// (holds back 1-3 trailing incomplete UTF-8 prefix bytes while the session is still alive).
    pub fn read_from_offset(
        &self,
        offset_bytes: Option<u64>,
        max_bytes: usize,
        strip_ansi: bool,
        hold_incomplete_tail: bool,
    ) -> (String, u64) {
        let ring_len_u64 = u64::try_from(self.ring.len()).unwrap_or(u64::MAX);
        let ring_start_offset = self.total_bytes.saturating_sub(ring_len_u64);

        let raw: Vec<u8> = match offset_bytes {
            Some(off) if off >= self.total_bytes => Vec::new(),
            Some(off) => {
                let effective_start = off.max(ring_start_offset);
                let skip_u64 = effective_start.saturating_sub(ring_start_offset);
                let skip = usize::try_from(skip_u64).unwrap_or(self.ring.len());
                let available = self.ring.len().saturating_sub(skip);
                let take = available.min(max_bytes);
                self.ring.iter().skip(skip).take(take).copied().collect()
            }
            None => self.tail_bytes(max_bytes),
        };

        // Hold back trailing incomplete multi-byte UTF-8 sequence (1-3 bytes) so it isn't
        // turned into \u{FFFD} and permanently dropped across consecutive cursor polls.
        let mut usable_len = raw.len();
        if hold_incomplete_tail && usable_len > 0 {
            let check_start = usable_len.saturating_sub(4);
            let tail_slice = skip_utf8_continuation_prefix(&raw[check_start..]);
            if let Err(err) = std::str::from_utf8(tail_slice)
                && err.error_len().is_none()
            {
                let incomplete_len = tail_slice.len().saturating_sub(err.valid_up_to());
                if incomplete_len > 0 && incomplete_len < 4 && usable_len >= incomplete_len {
                    usable_len -= incomplete_len;
                }
            }
        }

        let aligned = skip_utf8_continuation_prefix(&raw[..usable_len]);
        let text = String::from_utf8_lossy(aligned).into_owned();
        let out = if strip_ansi {
            strip_ansi_sequences(&text)
        } else {
            text
        };

        let next_offset = match offset_bytes {
            Some(off) if off >= self.total_bytes => self.total_bytes,
            Some(off) => {
                let effective_start = off.max(ring_start_offset);
                effective_start
                    .saturating_add(u64::try_from(usable_len).unwrap_or(0))
                    .min(self.total_bytes)
            }
            None => self.total_bytes,
        };
        (out, next_offset)
    }

    pub fn tail_text(&self, max_bytes: usize, strip_ansi: bool) -> String {
        self.read_from_offset(None, max_bytes, strip_ansi, false).0
    }

    pub fn log_path(&self) -> Option<&Path> {
        self.log_path.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_osc7_cwd_osc2_title_osc777_ready_and_split_chunk_urls() {
        let mut scanner = TerminalMetadataScanner::default();
        scanner.feed(b"\x1b]2;cargo test\x07");
        scanner.feed(b"\x1b]7;file://devbox/home/jpster/my%20repo\x1b\\");
        scanner.feed(b"\x1b]777;harpia-ready\x07");
        // Split URL across two chunks: must NOT record truncated `http://127.0.0.1:41`
        scanner.feed(b"  \x1b[32mLocal:\x1b[0m   http://127.0.0.1:41");
        assert!(scanner.advertised_urls.is_empty());
        scanner.feed(b"73/app\r\n");

        assert_eq!(scanner.title.as_deref(), Some("cargo test"));
        assert_eq!(scanner.cwd.as_deref(), Some("/home/jpster/my repo"));
        assert!(scanner.prompt_ready);
        assert_eq!(
            scanner.advertised_urls,
            vec!["http://127.0.0.1:4173/app".to_owned()]
        );

        // Charset escape `ESC ( B` must not leak literal `B`
        assert_eq!(strip_ansi_sequences("ok\x1b(Bdone"), "okdone");

        // Multi-byte Unicode whitespace (NBSP \u{00A0}) must never panic on char boundary slicing
        scanner.feed("http://127.0.0.1:3000\u{00A0}".as_bytes());
        assert!(
            scanner
                .advertised_urls
                .contains(&"http://127.0.0.1:3000".to_owned())
        );
    }

    #[test]
    fn scrollback_offset_cursor_and_multibyte_utf8_boundary_alignment() {
        let dir = std::env::temp_dir().join(format!("harpia-hist-{}", uuid::Uuid::new_v4()));
        let log_path = dir.join("sess-1.log");
        {
            let mut hist = ScrollbackHistory::new(4096, Some(log_path.clone()));
            hist.append("❯ hello ─ world\n".as_bytes());
            let (first, off1) = hist.read_from_offset(Some(0), 1024, false, true);
            assert_eq!(first, "❯ hello ─ world\n");
            assert_eq!(off1, hist.total_bytes());

            // Second read at current offset returns empty (zero duplication)
            let (empty, off2) = hist.read_from_offset(Some(off1), 1024, false, true);
            assert!(empty.is_empty());
            assert_eq!(off2, off1);

            // Slicing mid-UTF-8 byte skips continuation bytes cleanly without \u{FFFD}
            let (mid, _) = hist.read_from_offset(Some(1), 1024, false, true);
            assert!(!mid.contains('\u{FFFD}'));
            assert!(mid.starts_with(" hello"));

            // Trailing incomplete UTF-8 char is held back cleanly until remaining bytes arrive
            let mut split_hist = ScrollbackHistory::new(4096, None);
            let arrow = "ok❯".as_bytes(); // "ok" + 3-byte UTF-8 ❯
            split_hist.append(&arrow[..4]); // "ok" + first 2 bytes of ❯
            let (p1, o1) = split_hist.read_from_offset(Some(0), 1024, false, true);
            assert_eq!(p1, "ok");
            assert_eq!(o1, 2);
            split_hist.append(&arrow[4..]); // final byte of ❯
            let (p2, o2) = split_hist.read_from_offset(Some(o1), 1024, false, true);
            assert_eq!(p2, "❯");
            assert_eq!(o2, 5);
        }
        // Cold restore from persisted log
        let restored = ScrollbackHistory::new(4096, Some(log_path));
        assert_eq!(restored.tail_text(1024, true), "❯ hello ─ world\n");
        let _ = fs::remove_dir_all(&dir);
    }
}
