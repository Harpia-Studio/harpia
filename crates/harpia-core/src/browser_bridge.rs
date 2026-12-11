//! Real embedded browser bridge over Chrome DevTools Protocol (CDP).
//!
//! Spawns and manages headless Chromium/Chrome/Brave/Edge processes bound strictly to
//! loopback (`127.0.0.1`), speaks RFC 6455 WebSocket directly over `tokio::net::TcpStream`
//! with zero `unsafe` code, validates all URLs through `harpia_cdp::browser::validate_browser_url`,
//! and cleans up all child processes on drop.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_cdp::browser::{detect_chromium_binaries, validate_browser_url};
use harpia_protocol::ChromiumBinaryInfo;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::timeout;
use tracing::{debug, warn};
use uuid::Uuid;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const NO_CHROMIUM_BINARY_ERROR: &str = "No Chromium/Chrome/Edge binary found on host; install Chrome or Chromium to enable embedded browser";

const MAX_WS_HANDSHAKE_BYTES: usize = 16 * 1024;
const MAX_WS_FRAME_BYTES: usize = 64 * 1024 * 1024;
const MAX_DOWNLOAD_IMAGE_BYTES: usize = 25 * 1024 * 1024;
const MAX_BUFFERED_CDP_EVENTS: usize = 128;
const DEFAULT_CDP_TIMEOUT_SECS: u64 = 25;
const CHROME_STARTUP_TIMEOUT_SECS: u64 = 15;
const PRINT_PDF_CHUNK_BYTES: usize = 512 * 1024;
const IMAGE_READ_CHUNK_BYTES: usize = 512 * 1024;
const MIN_ZOOM_LEVEL: f64 = -4.0;
const MAX_ZOOM_LEVEL: f64 = 5.0;

pub const BROWSER_CDP_RPC_METHODS: &[&str] = &[
    "browser.cdp.status",
    "browser.cdp.detectBrowsers",
    "browser.cdp.tabCreate",
    "browser.cdp.tabClose",
    "browser.cdp.tabShow",
    "browser.cdp.listTabs",
    "browser.cdp.goto",
    "browser.cdp.reload",
    "browser.cdp.stop",
    "browser.cdp.goBack",
    "browser.cdp.goForward",
    "browser.cdp.eval",
    "browser.cdp.mouseMove",
    "browser.cdp.mouseDown",
    "browser.cdp.mouseUp",
    "browser.cdp.mouseWheel",
    "browser.cdp.keypress",
    "browser.cdp.keyboardInsertText",
    "browser.cdp.zoom",
    "browser.cdp.resize",
    "browser.cdp.siteDisplay",
    "browser.cdp.setSiteColorScheme",
    "browser.cdp.findInPage",
    "browser.cdp.stopFindInPage",
    "browser.cdp.screencastStart",
    "browser.cdp.screencastStop",
    "browser.cdp.screencastAck",
    "browser.cdp.captureScreenshot",
    "browser.cdp.printPdf",
    "browser.cdp.readPrintPdf",
    "browser.cdp.releasePrintPdf",
    "browser.cdp.saveImage",
    "browser.cdp.readImage",
    "browser.cdp.dropFiles",
    "browser.cdp.grabAtPoint",
    "browser.cdp.getCookies",
    "browser.cdp.setCookies",
    "browser.cdp.importCookies",
    "browser.cdp.clearCookies",
    "browser.cdp.certificateProceed",
    "browser.cdp.addWordToDictionary",
    "browser.cdp.replaceMisspelling",
];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn sanitize_profile_name(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or("default").trim();
    let cleaned: String = trimmed
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "default".to_owned()
    } else {
        cleaned
    }
}

fn extract_site_key(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return None;
    }
    let host = if let Some(v6) = authority.strip_prefix('[') {
        v6.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        None
    } else {
        Some(host.to_owned())
    }
}

fn zoom_factor_from_level(level: f64) -> f64 {
    1.2_f64.powf(level)
}

// ---------------------------------------------------------------------------
// Pure-Rust Base64 codec (RFC 4648)
// ---------------------------------------------------------------------------

const B64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(char::from(B64_ALPHABET[((triple >> 18) & 0x3f) as usize]));
        out.push(char::from(B64_ALPHABET[((triple >> 12) & 0x3f) as usize]));
        if chunk.len() > 1 {
            out.push(char::from(B64_ALPHABET[((triple >> 6) & 0x3f) as usize]));
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(char::from(B64_ALPHABET[(triple & 0x3f) as usize]));
        } else {
            out.push('=');
        }
    }
    out
}

fn b64_decode_char(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.is_empty() {
        return Ok(Vec::new());
    }
    if clean.len() % 4 == 1 {
        return Err("invalid base64 length".to_owned());
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks(4) {
        let mut vals = [0u8; 4];
        let mut pad = 0usize;
        for (idx, &byte) in chunk.iter().enumerate() {
            if byte == b'=' {
                pad += 1;
                vals[idx] = 0;
            } else {
                vals[idx] = b64_decode_char(byte)
                    .ok_or_else(|| format!("invalid base64 byte: 0x{byte:02x}"))?;
            }
        }
        if chunk.len() < 4 {
            pad += 4 - chunk.len();
        }
        let triple = (u32::from(vals[0]) << 18)
            | (u32::from(vals[1]) << 12)
            | (u32::from(vals[2]) << 6)
            | u32::from(vals[3]);
        out.push(((triple >> 16) & 0xff) as u8);
        if pad < 2 {
            out.push(((triple >> 8) & 0xff) as u8);
        }
        if pad < 1 {
            out.push((triple & 0xff) as u8);
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Chromium binary discovery
// ---------------------------------------------------------------------------

pub fn discover_chromium_binaries() -> Vec<ChromiumBinaryInfo> {
    let mut found = Vec::new();
    let mut seen_paths = std::collections::HashSet::new();

    for env_key in ["HARPIA_CHROMIUM_BIN", "CHROME_PATH", "CHROMIUM_PATH"] {
        if let Ok(raw) = std::env::var(env_key) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                let p = PathBuf::from(trimmed);
                if p.is_file() {
                    let s = p.display().to_string();
                    if seen_paths.insert(s.clone()) {
                        found.push(ChromiumBinaryInfo {
                            name: p
                                .file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("chromium")
                                .to_owned(),
                            path: s,
                        });
                    }
                }
            }
        }
    }

    for info in detect_chromium_binaries() {
        if seen_paths.insert(info.path.clone()) {
            found.push(info);
        }
    }

    let extra_path_names: &[(&str, &str)] = &[
        ("microsoft-edge", "microsoft-edge"),
        ("microsoft-edge-stable", "microsoft-edge-stable"),
        ("brave", "brave"),
        ("chrome", "chrome"),
    ];
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    for (name, bin) in extra_path_names {
        for dir in std::env::split_paths(&path_var) {
            let full = dir.join(bin);
            if full.is_file() {
                let s = full.display().to_string();
                if seen_paths.insert(s.clone()) {
                    found.push(ChromiumBinaryInfo {
                        name: (*name).to_owned(),
                        path: s,
                    });
                }
                break;
            }
        }
    }

    let platform_candidates: &[(&str, &str)] = &[
        #[cfg(target_os = "linux")]
        ("google-chrome", "/usr/bin/google-chrome"),
        #[cfg(target_os = "linux")]
        ("google-chrome-stable", "/usr/bin/google-chrome-stable"),
        #[cfg(target_os = "linux")]
        ("chromium", "/usr/bin/chromium"),
        #[cfg(target_os = "linux")]
        ("chromium-browser", "/usr/bin/chromium-browser"),
        #[cfg(target_os = "linux")]
        ("chromium-snap", "/snap/bin/chromium"),
        #[cfg(target_os = "linux")]
        ("brave-browser", "/usr/bin/brave-browser"),
        #[cfg(target_os = "linux")]
        ("microsoft-edge", "/usr/bin/microsoft-edge"),
        #[cfg(target_os = "macos")]
        (
            "google-chrome",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ),
        #[cfg(target_os = "macos")]
        (
            "brave-browser",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        ),
        #[cfg(target_os = "macos")]
        (
            "microsoft-edge",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ),
        #[cfg(target_os = "macos")]
        (
            "chromium",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ),
        #[cfg(target_os = "windows")]
        (
            "google-chrome",
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        ),
        #[cfg(target_os = "windows")]
        (
            "google-chrome-x86",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        ),
        #[cfg(target_os = "windows")]
        (
            "microsoft-edge",
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        ),
        #[cfg(target_os = "windows")]
        (
            "microsoft-edge-x64",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ),
        #[cfg(target_os = "windows")]
        (
            "brave-browser",
            r"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe",
        ),
    ];

    for (name, path) in platform_candidates {
        let pb = PathBuf::from(path);
        if pb.is_file() {
            let s = pb.display().to_string();
            if seen_paths.insert(s.clone()) {
                found.push(ChromiumBinaryInfo {
                    name: (*name).to_owned(),
                    path: s,
                });
            }
        }
    }

    #[cfg(target_os = "windows")]
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        for (name, rel) in [
            (
                "google-chrome-user",
                r"Google\Chrome\Application\chrome.exe",
            ),
            (
                "brave-browser-user",
                r"BraveSoftware\Brave-Browser\Application\brave.exe",
            ),
            ("chromium-user", r"Chromium\Application\chrome.exe"),
        ] {
            let pb = PathBuf::from(&local_app_data).join(rel);
            if pb.is_file() {
                let s = pb.display().to_string();
                if seen_paths.insert(s.clone()) {
                    found.push(ChromiumBinaryInfo {
                        name: name.to_owned(),
                        path: s,
                    });
                }
            }
        }
    }

    found
}

// ---------------------------------------------------------------------------
// Pure-Rust Loopback RFC 6455 WebSocket Client for CDP
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedLoopbackWsUrl {
    host: String,
    port: u16,
    path: String,
}

fn parse_loopback_ws_url(raw: &str) -> Result<ParsedLoopbackWsUrl, String> {
    let rest = raw
        .trim()
        .strip_prefix("ws://")
        .ok_or_else(|| format!("CDP WebSocket URL must use ws:// scheme: '{raw}'"))?;
    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    if authority.contains('@') {
        return Err("CDP WebSocket URL must not contain credentials".to_owned());
    }
    let (host, port_str) = if let Some(v6_rest) = authority.strip_prefix('[') {
        let close = v6_rest
            .find(']')
            .ok_or_else(|| "malformed IPv6 host in CDP WebSocket URL".to_owned())?;
        let h = &v6_rest[..close];
        let after = &v6_rest[close + 1..];
        let p = after
            .strip_prefix(':')
            .ok_or_else(|| "missing port in CDP WebSocket URL".to_owned())?;
        (h.to_ascii_lowercase(), p)
    } else {
        let (h, p) = authority
            .rsplit_once(':')
            .ok_or_else(|| "missing port in CDP WebSocket URL".to_owned())?;
        (h.to_ascii_lowercase(), p)
    };
    if host != "127.0.0.1" && host != "::1" && host != "localhost" {
        return Err(format!("refusing non-loopback CDP WebSocket host '{host}'"));
    }
    let port = port_str
        .parse::<u16>()
        .map_err(|_| format!("invalid port '{port_str}' in CDP WebSocket URL"))?;
    if port == 0 {
        return Err("CDP WebSocket port cannot be 0".to_owned());
    }
    Ok(ParsedLoopbackWsUrl {
        host,
        port,
        path: path.to_owned(),
    })
}

fn parse_devtools_ws_line(line: &str) -> Option<String> {
    let marker = "DevTools listening on ";
    let idx = line.find(marker)?;
    let url = line[idx + marker.len()..].trim();
    if url.starts_with("ws://") {
        Some(url.to_owned())
    } else {
        None
    }
}

struct CdpWebSocket {
    stream: TcpStream,
    read_buf: Vec<u8>,
}

impl CdpWebSocket {
    async fn connect(ws_url: &str) -> Result<Self, String> {
        let parsed = parse_loopback_ws_url(ws_url)?;
        let connect_addr = if parsed.host == "::1" {
            format!("[::1]:{}", parsed.port)
        } else {
            format!("127.0.0.1:{}", parsed.port)
        };
        let mut stream = timeout(Duration::from_secs(10), TcpStream::connect(&connect_addr))
            .await
            .map_err(|_| format!("timed out connecting to CDP endpoint {connect_addr}"))?
            .map_err(|e| format!("failed to connect to CDP endpoint {connect_addr}: {e}"))?;
        let _ = stream.set_nodelay(true);

        let key = base64_encode(Uuid::new_v4().as_bytes());
        let host_header = if parsed.host == "::1" {
            format!("[::1]:{}", parsed.port)
        } else {
            format!("{}:{}", parsed.host, parsed.port)
        };
        let req = format!(
            "GET {} HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {}\r\nSec-WebSocket-Version: 13\r\n\r\n",
            parsed.path, host_header, key
        );
        stream
            .write_all(req.as_bytes())
            .await
            .map_err(|e| format!("failed to write CDP WebSocket handshake: {e}"))?;
        stream
            .flush()
            .await
            .map_err(|e| format!("failed to flush CDP WebSocket handshake: {e}"))?;

        let mut header_buf = Vec::with_capacity(512);
        let mut tmp = [0u8; 1024];
        let header_end = loop {
            if let Some(pos) = header_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            if header_buf.len() >= MAX_WS_HANDSHAKE_BYTES {
                return Err("CDP WebSocket handshake response headers too large".to_owned());
            }
            let n = timeout(Duration::from_secs(10), stream.read(&mut tmp))
                .await
                .map_err(|_| "timed out reading CDP WebSocket handshake".to_owned())?
                .map_err(|e| format!("failed reading CDP WebSocket handshake: {e}"))?;
            if n == 0 {
                return Err("CDP WebSocket closed before handshake completed".to_owned());
            }
            header_buf.extend_from_slice(&tmp[..n]);
        };

        let header_text = String::from_utf8_lossy(&header_buf[..header_end]);
        let status_line = header_text.lines().next().unwrap_or("");
        if !status_line.contains(" 101 ") && !status_line.ends_with(" 101") {
            return Err(format!("CDP WebSocket upgrade rejected: '{status_line}'"));
        }

        let leftover = header_buf[header_end..].to_vec();
        Ok(Self {
            stream,
            read_buf: leftover,
        })
    }

    async fn read_exact_bytes(&mut self, len: usize) -> Result<Vec<u8>, String> {
        while self.read_buf.len() < len {
            let mut chunk = [0u8; 8192];
            let n = self
                .stream
                .read(&mut chunk)
                .await
                .map_err(|e| format!("CDP WebSocket read error: {e}"))?;
            if n == 0 {
                return Err("CDP WebSocket connection closed".to_owned());
            }
            self.read_buf.extend_from_slice(&chunk[..n]);
        }
        let rest = self.read_buf.split_off(len);
        let out = std::mem::replace(&mut self.read_buf, rest);
        Ok(out)
    }

    async fn send_frame(&mut self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        let mut frame = Vec::with_capacity(14 + payload.len());
        frame.push(0x80 | (opcode & 0x0f));
        let len = payload.len();
        if len < 126 {
            frame.push(0x80 | (len as u8));
        } else if len <= 65535 {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }
        let mask_uuid = Uuid::new_v4();
        let mask_bytes = mask_uuid.as_bytes();
        let mask = [mask_bytes[0], mask_bytes[1], mask_bytes[2], mask_bytes[3]];
        frame.extend_from_slice(&mask);
        for (i, &b) in payload.iter().enumerate() {
            frame.push(b ^ mask[i & 3]);
        }
        self.stream
            .write_all(&frame)
            .await
            .map_err(|e| format!("CDP WebSocket write error: {e}"))?;
        self.stream
            .flush()
            .await
            .map_err(|e| format!("CDP WebSocket flush error: {e}"))?;
        Ok(())
    }

    async fn send_text(&mut self, text: &str) -> Result<(), String> {
        self.send_frame(0x1, text.as_bytes()).await
    }

    async fn recv_text(&mut self) -> Result<String, String> {
        let mut message = Vec::new();
        let mut expecting_continuation = false;
        loop {
            let hdr = self.read_exact_bytes(2).await?;
            let fin = (hdr[0] & 0x80) != 0;
            let opcode = hdr[0] & 0x0f;
            let masked = (hdr[1] & 0x80) != 0;
            let len_code = hdr[1] & 0x7f;

            let payload_len: usize = if len_code < 126 {
                usize::from(len_code)
            } else if len_code == 126 {
                let ext = self.read_exact_bytes(2).await?;
                usize::from(u16::from_be_bytes([ext[0], ext[1]]))
            } else {
                let ext = self.read_exact_bytes(8).await?;
                let raw = u64::from_be_bytes([
                    ext[0], ext[1], ext[2], ext[3], ext[4], ext[5], ext[6], ext[7],
                ]);
                usize::try_from(raw)
                    .map_err(|_| "CDP WebSocket frame length exceeds platform usize".to_owned())?
            };

            if payload_len > MAX_WS_FRAME_BYTES {
                return Err(format!(
                    "CDP WebSocket frame exceeds max limit ({payload_len} bytes)"
                ));
            }

            let mask_key = if masked {
                let m = self.read_exact_bytes(4).await?;
                Some([m[0], m[1], m[2], m[3]])
            } else {
                None
            };

            let mut payload = if payload_len > 0 {
                self.read_exact_bytes(payload_len).await?
            } else {
                Vec::new()
            };
            if let Some(mask) = mask_key {
                for (i, b) in payload.iter_mut().enumerate() {
                    *b ^= mask[i & 3];
                }
            }

            match opcode {
                0x9 => {
                    // Ping -> reply with Pong carrying identical payload.
                    let _ = self.send_frame(0xA, &payload).await;
                }
                0xA => {
                    // Pong -> ignore.
                }
                0x8 => {
                    // Close frame.
                    let _ = self.send_frame(0x8, &[]).await;
                    return Err("CDP WebSocket closed by peer".to_owned());
                }
                0x1 | 0x2 => {
                    if expecting_continuation {
                        message.clear();
                    }
                    if message.len().saturating_add(payload.len()) > MAX_WS_FRAME_BYTES {
                        return Err("CDP WebSocket fragmented message exceeds max limit".to_owned());
                    }
                    message.extend_from_slice(&payload);
                    if fin {
                        return String::from_utf8(message)
                            .map_err(|e| format!("CDP WebSocket text frame invalid UTF-8: {e}"));
                    }
                    expecting_continuation = true;
                }
                0x0 => {
                    if !expecting_continuation {
                        continue;
                    }
                    if message.len().saturating_add(payload.len()) > MAX_WS_FRAME_BYTES {
                        return Err("CDP WebSocket fragmented message exceeds max limit".to_owned());
                    }
                    message.extend_from_slice(&payload);
                    if fin {
                        return String::from_utf8(message)
                            .map_err(|e| format!("CDP WebSocket text frame invalid UTF-8: {e}"));
                    }
                }
                _ => {
                    // Ignore unknown opcodes.
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// CDP Connection + Screencast Frame Buffer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreencastFrameRecord {
    pub seq: u64,
    pub cdp_session_id: i64,
    pub data: String,
    pub format: String,
    pub metadata: Value,
    pub timestamp_ms: u64,
}

struct CdpConnection {
    ws: AsyncMutex<CdpWebSocket>,
    next_id: AtomicU64,
    latest_screencast_frame: StdMutex<Option<ScreencastFrameRecord>>,
    screencast_seq: AtomicU64,
    recent_events: StdMutex<VecDeque<Value>>,
}

impl CdpConnection {
    async fn connect(ws_url: &str) -> Result<Self, String> {
        let ws = CdpWebSocket::connect(ws_url).await?;
        Ok(Self {
            ws: AsyncMutex::new(ws),
            next_id: AtomicU64::new(1),
            latest_screencast_frame: StdMutex::new(None),
            screencast_seq: AtomicU64::new(0),
            recent_events: StdMutex::new(VecDeque::new()),
        })
    }

    fn record_event(&self, event: Value) {
        if let Some(method) = event.get("method").and_then(Value::as_str)
            && method == "Page.screencastFrame"
            && let Some(params) = event.get("params")
            && let Some(data) = params.get("data").and_then(Value::as_str)
        {
            let cdp_session_id = params.get("sessionId").and_then(Value::as_i64).unwrap_or(0);
            let metadata = params.get("metadata").cloned().unwrap_or_else(|| json!({}));
            let seq = self.screencast_seq.fetch_add(1, Ordering::Relaxed) + 1;
            if let Ok(mut slot) = self.latest_screencast_frame.lock() {
                *slot = Some(ScreencastFrameRecord {
                    seq,
                    cdp_session_id,
                    data: data.to_owned(),
                    format: "jpeg".to_owned(),
                    metadata,
                    timestamp_ms: now_ms(),
                });
            }
        }
        if let Ok(mut buf) = self.recent_events.lock() {
            if buf.len() >= MAX_BUFFERED_CDP_EVENTS {
                buf.pop_front();
            }
            buf.push_back(event);
        }
    }

    fn take_latest_screencast_frame(&self) -> Option<ScreencastFrameRecord> {
        self.latest_screencast_frame
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
    }

    async fn send_command(&self, method: &str, params: Value) -> Result<Value, String> {
        self.send_command_with_timeout(
            method,
            params,
            Duration::from_secs(DEFAULT_CDP_TIMEOUT_SECS),
        )
        .await
    }

    async fn send_command_with_timeout(
        &self,
        method: &str,
        params: Value,
        cmd_timeout: Duration,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        let text = serde_json::to_string(&payload)
            .map_err(|e| format!("failed to serialize CDP command {method}: {e}"))?;

        let mut ws = self.ws.lock().await;
        timeout(cmd_timeout, ws.send_text(&text))
            .await
            .map_err(|_| format!("timed out sending CDP command {method}"))??;

        let deadline = tokio::time::Instant::now() + cmd_timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(format!("timed out waiting for CDP response to {method}"));
            }
            let raw = timeout(remaining, ws.recv_text())
                .await
                .map_err(|_| format!("timed out waiting for CDP response to {method}"))??;
            let parsed: Value =
                serde_json::from_str(&raw).map_err(|e| format!("invalid JSON from CDP: {e}"))?;

            if let Some(resp_id) = parsed.get("id").and_then(Value::as_u64) {
                if resp_id == id {
                    if let Some(err_obj) = parsed.get("error") {
                        let code = err_obj.get("code").and_then(Value::as_i64).unwrap_or(-1);
                        let msg = err_obj
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("unknown CDP error");
                        return Err(format!("CDP {method} failed ({code}): {msg}"));
                    }
                    return Ok(parsed.get("result").cloned().unwrap_or_else(|| json!({})));
                }
            } else if parsed.get("method").is_some() {
                self.record_event(parsed);
            }
        }
    }

    async fn poll_screencast_frame(&self, wait: Duration) -> Option<ScreencastFrameRecord> {
        if let Some(frame) = self.take_latest_screencast_frame() {
            return Some(frame);
        }
        let Ok(mut ws) = self.ws.try_lock() else {
            return None;
        };
        if let Ok(Ok(raw)) = timeout(wait, ws.recv_text()).await
            && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
            && parsed.get("method").is_some()
        {
            self.record_event(parsed);
        }
        self.take_latest_screencast_frame()
    }
}

// ---------------------------------------------------------------------------
// Managed Chromium Process & Tab State
// ---------------------------------------------------------------------------

struct ChromiumProcessState {
    port: u16,
    user_data_dir: PathBuf,
    browser_conn: Arc<CdpConnection>,
}

struct ManagedChild {
    profile: String,
    child: Child,
}

#[derive(Debug, Clone)]
struct TabViewportState {
    width: u32,
    height: u32,
    device_scale_factor: f64,
    mobile: bool,
}

impl Default for TabViewportState {
    fn default() -> Self {
        Self {
            width: 1280,
            height: 800,
            device_scale_factor: 1.0,
            mobile: false,
        }
    }
}

struct BrowserTabState {
    page_id: String,
    target_id: String,
    profile: String,
    index: usize,
    url: String,
    title: String,
    can_go_back: bool,
    can_go_forward: bool,
    zoom_level: f64,
    site_has_zoom: bool,
    color_scheme: Option<String>,
    viewport: TabViewportState,
    cursor_x: f64,
    cursor_y: f64,
    screencast_active: bool,
    screencast_format: String,
    screencast_subscription_id: Option<String>,
    last_cdp_screencast_session_id: Option<i64>,
    last_find_query: Option<String>,
    conn: Arc<CdpConnection>,
}

struct PrintPdfEntry {
    path: PathBuf,
    size: u64,
    created_at_ms: u64,
}

struct CachedImageEntry {
    mime_type: String,
    bytes: Vec<u8>,
}

#[derive(Default)]
struct BridgeState {
    processes: HashMap<String, ChromiumProcessState>,
    tabs: HashMap<String, BrowserTabState>,
    tab_order: Vec<String>,
    active_tab_id: Option<String>,
    prints: HashMap<String, PrintPdfEntry>,
    cached_images: HashMap<String, CachedImageEntry>,
    screencast_subs: HashMap<String, String>, // subscription_id -> page_id
}

pub struct BrowserCdpBridge {
    profile_base_dir: PathBuf,
    binary_override: Option<Option<PathBuf>>,
    state: AsyncMutex<BridgeState>,
    children: StdMutex<Vec<ManagedChild>>,
    http_client: reqwest::Client,
}

impl Default for BrowserCdpBridge {
    fn default() -> Self {
        let base = dirs::data_local_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join("harpia");
        Self::new(base)
    }
}

impl Drop for BrowserCdpBridge {
    fn drop(&mut self) {
        if let Ok(mut list) = self.children.lock() {
            for managed in list.iter_mut() {
                if let Err(err) = managed.child.start_kill() {
                    debug!(
                        profile = %managed.profile,
                        error = %err,
                        "browser_bridge: child already exited during drop"
                    );
                }
            }
            // Reap killed browser children briefly so profile directories are not still written to on exit.
            let deadline = std::time::Instant::now() + Duration::from_millis(500);
            while std::time::Instant::now() < deadline {
                let mut any_alive = false;
                for managed in list.iter_mut() {
                    if matches!(managed.child.try_wait(), Ok(None)) {
                        any_alive = true;
                    }
                }
                if !any_alive {
                    break;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            list.clear();
        }
    }
}

impl BrowserCdpBridge {
    pub fn new(profile_base_dir: PathBuf) -> Self {
        let http_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            profile_base_dir,
            binary_override: None,
            state: AsyncMutex::new(BridgeState::default()),
            children: StdMutex::new(Vec::new()),
            http_client,
        }
    }

    #[cfg(test)]
    fn with_binary_override(profile_base_dir: PathBuf, binary: Option<PathBuf>) -> Self {
        let mut bridge = Self::new(profile_base_dir);
        bridge.binary_override = Some(binary);
        bridge
    }

    fn resolve_chromium_binary(&self) -> Result<PathBuf, String> {
        if let Some(ref forced) = self.binary_override {
            return forced
                .clone()
                .ok_or_else(|| NO_CHROMIUM_BINARY_ERROR.to_owned());
        }
        let binaries = discover_chromium_binaries();
        binaries
            .first()
            .map(|b| PathBuf::from(&b.path))
            .ok_or_else(|| NO_CHROMIUM_BINARY_ERROR.to_owned())
    }

    fn profiles_root(&self) -> PathBuf {
        self.profile_base_dir.join("browser-profiles")
    }

    fn prints_root(&self) -> PathBuf {
        std::env::temp_dir().join("harpia-browser-prints")
    }

    fn saved_images_root(&self) -> PathBuf {
        dirs::download_dir().unwrap_or_else(|| std::env::temp_dir().join("harpia-browser-images"))
    }

    fn custom_dictionary_path(&self) -> PathBuf {
        self.profiles_root().join("custom-dictionary.txt")
    }

    async fn ensure_chromium_for_profile(
        &self,
        profile: &str,
    ) -> Result<(u16, Arc<CdpConnection>), String> {
        let sanitized = sanitize_profile_name(Some(profile));
        {
            let guard = self.state.lock().await;
            if let Some(proc_state) = guard.processes.get(&sanitized) {
                return Ok((proc_state.port, Arc::clone(&proc_state.browser_conn)));
            }
        }

        let binary = self.resolve_chromium_binary()?;
        let user_data_dir = self.profiles_root().join(&sanitized);
        tokio::fs::create_dir_all(&user_data_dir)
            .await
            .map_err(|e| format!("failed to create browser profile dir: {e}"))?;

        let mut cmd = Command::new(&binary);
        cmd.arg("--headless=new")
            .arg("--remote-debugging-port=0")
            .arg("--remote-debugging-address=127.0.0.1")
            .arg(format!("--user-data-dir={}", user_data_dir.display()))
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("--disable-background-networking")
            .arg("--disable-sync")
            .arg("--disable-translate")
            .arg("--metrics-recording-only")
            .arg("--disable-features=Translate")
            .arg("--window-size=1280,800")
            .arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "failed to spawn Chromium binary '{}': {e}",
                binary.display()
            )
        })?;

        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "failed to capture Chromium stderr for CDP port discovery".to_owned())?;

        let ws_url_result = timeout(
            Duration::from_secs(CHROME_STARTUP_TIMEOUT_SECS),
            read_devtools_ws_from_stderr_or_file(stderr, &user_data_dir),
        )
        .await;

        let browser_ws_url = match ws_url_result {
            Ok(Ok(url)) => url,
            Ok(Err(e)) => {
                let _ = child.start_kill();
                return Err(e);
            }
            Err(_) => {
                let _ = child.start_kill();
                return Err(format!(
                    "timed out waiting for Chromium DevTools endpoint (binary: {})",
                    binary.display()
                ));
            }
        };

        let parsed = parse_loopback_ws_url(&browser_ws_url)?;
        let port = parsed.port;

        // Keep stderr draining in background so Chromium never blocks on pipe buffer.
        let browser_conn = match CdpConnection::connect(&browser_ws_url).await {
            Ok(conn) => Arc::new(conn),
            Err(e) => {
                let _ = child.start_kill();
                return Err(e);
            }
        };

        if let Ok(mut children_guard) = self.children.lock() {
            children_guard.push(ManagedChild {
                profile: sanitized.clone(),
                child,
            });
        }

        let mut guard = self.state.lock().await;
        guard.processes.insert(
            sanitized,
            ChromiumProcessState {
                port,
                user_data_dir,
                browser_conn: Arc::clone(&browser_conn),
            },
        );
        Ok((port, browser_conn))
    }

    async fn resolve_tab_conn(&self, page_id: &str) -> Result<Arc<CdpConnection>, String> {
        let guard = self.state.lock().await;
        let tab = guard
            .tabs
            .get(page_id)
            .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
        Ok(Arc::clone(&tab.conn))
    }

    fn tab_info_json(tab: &BrowserTabState, active_tab_id: Option<&str>) -> Value {
        json!({
            "browserPageId": tab.page_id,
            "targetId": tab.target_id,
            "index": tab.index,
            "url": tab.url,
            "title": tab.title,
            "active": active_tab_id == Some(tab.page_id.as_str()),
            "canGoBack": tab.can_go_back,
            "canGoForward": tab.can_go_forward,
            "profileId": tab.profile,
            "loaded": true,
            "loadError": Value::Null,
            "certificateFailure": Value::Null
        })
    }

    fn site_display_json(tab: &BrowserTabState) -> Value {
        json!({
            "site": extract_site_key(&tab.url),
            "zoomLevel": tab.zoom_level,
            "siteHasZoom": tab.site_has_zoom,
            "colorScheme": tab.color_scheme,
        })
    }

    async fn refresh_tab_metadata(&self, page_id: &str) -> Result<Value, String> {
        let conn = self.resolve_tab_conn(page_id).await?;
        let history = conn
            .send_command("Page.getNavigationHistory", json!({}))
            .await
            .ok();
        let mut url_opt: Option<String> = None;
        let mut title_opt: Option<String> = None;
        let mut can_go_back = false;
        let mut can_go_forward = false;

        if let Some(ref hist) = history {
            let current_idx = hist
                .get("currentIndex")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            if let Some(entries) = hist.get("entries").and_then(Value::as_array) {
                can_go_back = current_idx > 0;
                can_go_forward = current_idx + 1 < entries.len();
                if let Some(entry) = entries.get(current_idx) {
                    if let Some(u) = entry.get("url").and_then(Value::as_str) {
                        url_opt = Some(u.to_owned());
                    }
                    if let Some(t) = entry.get("title").and_then(Value::as_str)
                        && !t.is_empty()
                    {
                        title_opt = Some(t.to_owned());
                    }
                }
            }
        }

        if title_opt.is_none()
            && let Ok(eval_res) = conn
                .send_command(
                    "Runtime.evaluate",
                    json!({
                        "expression": "document.title || ''",
                        "returnByValue": true
                    }),
                )
                .await
            && let Some(t) = eval_res
                .get("result")
                .and_then(|r| r.get("value"))
                .and_then(Value::as_str)
        {
            title_opt = Some(t.to_owned());
        }

        let mut guard = self.state.lock().await;
        let active_id = guard.active_tab_id.clone();
        let tab = guard
            .tabs
            .get_mut(page_id)
            .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
        if let Some(u) = url_opt {
            tab.url = u;
        }
        if let Some(t) = title_opt {
            tab.title = t;
        }
        tab.can_go_back = can_go_back;
        tab.can_go_forward = can_go_forward;
        Ok(Self::tab_info_json(tab, active_id.as_deref()))
    }

    // -----------------------------------------------------------------------
    // RPC Implementations
    // -----------------------------------------------------------------------

    pub async fn status(&self) -> Result<Value, String> {
        let binaries = if let Some(ref forced) = self.binary_override {
            match forced {
                Some(p) => vec![ChromiumBinaryInfo {
                    name: p
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("chromium")
                        .to_owned(),
                    path: p.display().to_string(),
                }],
                None => Vec::new(),
            }
        } else {
            discover_chromium_binaries()
        };
        let guard = self.state.lock().await;
        let profiles: Vec<Value> = guard
            .processes
            .iter()
            .map(|(name, p)| {
                json!({
                    "profile": name,
                    "port": p.port,
                    "userDataDir": p.user_data_dir.display().to_string(),
                })
            })
            .collect();
        Ok(json!({
            "available": !binaries.is_empty(),
            "binaryPath": binaries.first().map(|b| b.path.clone()),
            "binaries": binaries,
            "activeTabs": guard.tabs.len(),
            "activeProfiles": guard.processes.keys().cloned().collect::<Vec<_>>(),
            "profiles": profiles,
        }))
    }

    pub async fn detect_browsers(&self) -> Result<Value, String> {
        let binaries = discover_chromium_binaries();
        let browsers: Vec<Value> = binaries
            .iter()
            .map(|b| {
                let lower = b.name.to_ascii_lowercase();
                let family = if lower.contains("brave") {
                    "brave"
                } else if lower.contains("edge") || lower.contains("msedge") {
                    "edge"
                } else if lower.contains("chromium") {
                    "chromium"
                } else {
                    "chrome"
                };
                json!({
                    "family": family,
                    "label": b.name,
                    "path": b.path,
                    "profiles": [{ "name": "Default", "directory": "Default" }],
                    "selectedProfile": "Default"
                })
            })
            .collect();
        Ok(json!({ "browsers": browsers }))
    }

    pub async fn tab_create(&self, params: Value) -> Result<Value, String> {
        let profile = sanitize_profile_name(
            params
                .get("profile")
                .or_else(|| params.get("profileId"))
                .and_then(Value::as_str),
        );
        let raw_url = params
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("about:blank");
        let safe_url = validate_browser_url(raw_url).map_err(|e| e.to_string())?;

        let width = params
            .get("width")
            .or_else(|| params.get("viewportWidth"))
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v >= 200)
            .unwrap_or(1280);
        let height = params
            .get("height")
            .or_else(|| params.get("viewportHeight"))
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v >= 150)
            .unwrap_or(800);
        let device_scale_factor = params
            .get("deviceScaleFactor")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v > 0.0 && *v <= 4.0)
            .unwrap_or(1.0);
        let mobile = params
            .get("mobile")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let (port, browser_conn) = self.ensure_chromium_for_profile(&profile).await?;
        let created = browser_conn
            .send_command("Target.createTarget", json!({ "url": safe_url }))
            .await?;
        let target_id = created
            .get("targetId")
            .and_then(Value::as_str)
            .ok_or_else(|| "CDP Target.createTarget did not return targetId".to_owned())?
            .to_owned();

        let page_ws_url = format!("ws://127.0.0.1:{port}/devtools/page/{target_id}");
        let page_conn = Arc::new(CdpConnection::connect(&page_ws_url).await?);

        let _ = page_conn.send_command("Page.enable", json!({})).await;
        let _ = page_conn.send_command("Runtime.enable", json!({})).await;
        let _ = page_conn.send_command("DOM.enable", json!({})).await;
        let _ = page_conn.send_command("Network.enable", json!({})).await;
        let _ = page_conn
            .send_command(
                "Emulation.setDeviceMetricsOverride",
                json!({
                    "width": width,
                    "height": height,
                    "deviceScaleFactor": device_scale_factor,
                    "mobile": mobile,
                }),
            )
            .await;

        let page_id = params
            .get("pageId")
            .or_else(|| params.get("browserPageId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("cdp-page-{}", Uuid::new_v4().simple()));

        let tab_info = {
            let mut guard = self.state.lock().await;
            let index = guard.tab_order.len();
            guard.tab_order.push(page_id.clone());
            guard.active_tab_id = Some(page_id.clone());
            let tab = BrowserTabState {
                page_id: page_id.clone(),
                target_id: target_id.clone(),
                profile,
                index,
                url: safe_url,
                title: String::new(),
                can_go_back: false,
                can_go_forward: false,
                zoom_level: 0.0,
                site_has_zoom: false,
                color_scheme: None,
                viewport: TabViewportState {
                    width,
                    height,
                    device_scale_factor,
                    mobile,
                },
                cursor_x: 0.0,
                cursor_y: 0.0,
                screencast_active: false,
                screencast_format: "jpeg".to_owned(),
                screencast_subscription_id: None,
                last_cdp_screencast_session_id: None,
                last_find_query: None,
                conn: page_conn,
            };
            let info = Self::tab_info_json(&tab, Some(page_id.as_str()));
            guard.tabs.insert(page_id.clone(), tab);
            info
        };

        Ok(json!({
            "ok": true,
            "browserPageId": page_id,
            "targetId": target_id,
            "tab": tab_info,
        }))
    }

    pub async fn tab_close(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let removed = {
            let mut guard = self.state.lock().await;
            let tab = guard.tabs.remove(&page_id);
            guard.tab_order.retain(|id| id != &page_id);
            for (idx, id) in guard.tab_order.clone().iter().enumerate() {
                if let Some(t) = guard.tabs.get_mut(id) {
                    t.index = idx;
                }
            }
            if guard.active_tab_id.as_deref() == Some(page_id.as_str()) {
                guard.active_tab_id = guard.tab_order.last().cloned();
            }
            guard.screencast_subs.retain(|_, pid| pid != &page_id);
            let browser_conn = tab
                .as_ref()
                .and_then(|t| guard.processes.get(&t.profile))
                .map(|p| Arc::clone(&p.browser_conn));
            (tab, browser_conn)
        };

        if let (Some(tab), Some(browser_conn)) = removed {
            let _ = browser_conn
                .send_command("Target.closeTarget", json!({ "targetId": tab.target_id }))
                .await;
            Ok(json!({ "ok": true, "closed": true, "browserPageId": page_id }))
        } else {
            Ok(json!({ "ok": true, "closed": false, "browserPageId": page_id }))
        }
    }

    pub async fn tab_show(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let tab = self.refresh_tab_metadata(&page_id).await?;
        Ok(json!({ "tab": tab }))
    }

    pub async fn list_tabs(&self) -> Result<Value, String> {
        let guard = self.state.lock().await;
        let active = guard.active_tab_id.as_deref();
        let tabs: Vec<Value> = guard
            .tab_order
            .iter()
            .filter_map(|id| guard.tabs.get(id))
            .map(|t| Self::tab_info_json(t, active))
            .collect();
        Ok(json!({ "tabs": tabs }))
    }

    pub async fn goto(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let raw_url = params
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing required 'url' parameter".to_owned())?;
        let safe_url = validate_browser_url(raw_url).map_err(|e| e.to_string())?;
        let conn = self.resolve_tab_conn(&page_id).await?;

        let nav_res = conn
            .send_command("Page.navigate", json!({ "url": safe_url }))
            .await?;
        if let Some(err_text) = nav_res.get("errorText").and_then(Value::as_str)
            && !err_text.is_empty()
        {
            return Err(format!("navigation failed: {err_text}"));
        }

        // Wait briefly for initial frame/title settle.
        tokio::time::sleep(Duration::from_millis(120)).await;
        let tab = self.refresh_tab_metadata(&page_id).await?;
        let final_url = tab
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or(&safe_url)
            .to_owned();
        let title = tab
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();

        Ok(json!({
            "ok": true,
            "url": final_url,
            "title": title,
            "frameId": nav_res.get("frameId").cloned().unwrap_or(Value::Null),
            "loaderId": nav_res.get("loaderId").cloned().unwrap_or(Value::Null),
            "tab": tab,
        }))
    }

    pub async fn reload(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let ignore_cache = params
            .get("ignoreCache")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let conn = self.resolve_tab_conn(&page_id).await?;
        conn.send_command("Page.reload", json!({ "ignoreCache": ignore_cache }))
            .await?;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let tab = self.refresh_tab_metadata(&page_id).await?;
        Ok(json!({
            "ok": true,
            "url": tab.get("url").cloned().unwrap_or_else(|| json!("")),
            "title": tab.get("title").cloned().unwrap_or_else(|| json!("")),
            "tab": tab,
        }))
    }

    pub async fn stop(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let conn = self.resolve_tab_conn(&page_id).await?;
        conn.send_command("Page.stopLoading", json!({})).await?;
        let tab = self.refresh_tab_metadata(&page_id).await?;
        Ok(json!({
            "ok": true,
            "url": tab.get("url").cloned().unwrap_or_else(|| json!("")),
            "title": tab.get("title").cloned().unwrap_or_else(|| json!("")),
            "tab": tab,
        }))
    }

    pub async fn go_history(&self, params: Value, delta: isize) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let conn = self.resolve_tab_conn(&page_id).await?;
        let history = conn
            .send_command("Page.getNavigationHistory", json!({}))
            .await?;
        let current_idx = history
            .get("currentIndex")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let entries = history
            .get("entries")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let target_idx_i64 = current_idx + (delta as i64);
        let mut navigated = false;
        if target_idx_i64 >= 0
            && let Ok(target_idx) = usize::try_from(target_idx_i64)
            && let Some(entry) = entries.get(target_idx)
            && let Some(entry_id) = entry.get("id").and_then(Value::as_i64)
        {
            conn.send_command(
                "Page.navigateToHistoryEntry",
                json!({ "entryId": entry_id }),
            )
            .await?;
            navigated = true;
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let tab = self.refresh_tab_metadata(&page_id).await?;
        Ok(json!({
            "ok": true,
            "navigated": navigated,
            "url": tab.get("url").cloned().unwrap_or_else(|| json!("")),
            "title": tab.get("title").cloned().unwrap_or_else(|| json!("")),
            "tab": tab,
        }))
    }

    pub async fn eval(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let expression = params
            .get("expression")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing required 'expression' parameter".to_owned())?;
        let await_promise = params
            .get("awaitPromise")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let conn = self.resolve_tab_conn(&page_id).await?;
        let res = conn
            .send_command(
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "returnByValue": true,
                    "awaitPromise": await_promise,
                }),
            )
            .await?;
        if let Some(exc) = res.get("exceptionDetails") {
            let text = exc
                .get("exception")
                .and_then(|e| e.get("description"))
                .and_then(Value::as_str)
                .or_else(|| exc.get("text").and_then(Value::as_str))
                .unwrap_or("JavaScript evaluation threw an exception");
            return Err(format!("browser_eval_error: {text}"));
        }
        let value = res
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null);
        let result_str = match &value {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            other => serde_json::to_string(other).unwrap_or_default(),
        };
        let origin = {
            let guard = self.state.lock().await;
            guard
                .tabs
                .get(&page_id)
                .map(|t| t.url.clone())
                .unwrap_or_default()
        };
        Ok(json!({
            "value": value,
            "result": result_str,
            "origin": origin,
        }))
    }

    pub async fn mouse_move(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let x = params
            .get("x")
            .and_then(Value::as_f64)
            .ok_or_else(|| "missing required 'x' coordinate".to_owned())?;
        let y = params
            .get("y")
            .and_then(Value::as_f64)
            .ok_or_else(|| "missing required 'y' coordinate".to_owned())?;
        let modifiers = parse_mouse_modifiers(params.get("modifiers"));
        let conn = {
            let mut guard = self.state.lock().await;
            let tab = guard
                .tabs
                .get_mut(&page_id)
                .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
            tab.cursor_x = x;
            tab.cursor_y = y;
            Arc::clone(&tab.conn)
        };
        conn.send_command(
            "Input.dispatchMouseEvent",
            json!({
                "type": "mouseMoved",
                "x": x,
                "y": y,
                "modifiers": modifiers,
            }),
        )
        .await?;
        Ok(json!({ "ok": true, "positioned": true }))
    }

    pub async fn mouse_button(&self, params: Value, pressed: bool) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let button = params
            .get("button")
            .and_then(Value::as_str)
            .unwrap_or("left");
        let cdp_button = match button {
            "right" => "right",
            "middle" => "middle",
            "back" => "back",
            "forward" => "forward",
            _ => "left",
        };
        let click_count = params
            .get("clickCount")
            .and_then(Value::as_i64)
            .unwrap_or(1);
        let modifiers = parse_mouse_modifiers(params.get("modifiers"));
        let (x, y, conn) = {
            let mut guard = self.state.lock().await;
            let tab = guard
                .tabs
                .get_mut(&page_id)
                .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
            if let Some(nx) = params.get("x").and_then(Value::as_f64) {
                tab.cursor_x = nx;
            }
            if let Some(ny) = params.get("y").and_then(Value::as_f64) {
                tab.cursor_y = ny;
            }
            (tab.cursor_x, tab.cursor_y, Arc::clone(&tab.conn))
        };
        conn.send_command(
            "Input.dispatchMouseEvent",
            json!({
                "type": if pressed { "mousePressed" } else { "mouseReleased" },
                "x": x,
                "y": y,
                "button": cdp_button,
                "clickCount": click_count,
                "modifiers": modifiers,
            }),
        )
        .await?;
        Ok(json!({ "ok": true, "positioned": true }))
    }

    pub async fn mouse_wheel(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let delta_x = params
            .get("dx")
            .or_else(|| params.get("deltaX"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let delta_y = params
            .get("dy")
            .or_else(|| params.get("deltaY"))
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let modifiers = parse_mouse_modifiers(params.get("modifiers"));
        let (x, y, conn) = {
            let mut guard = self.state.lock().await;
            let tab = guard
                .tabs
                .get_mut(&page_id)
                .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
            if let Some(nx) = params.get("x").and_then(Value::as_f64) {
                tab.cursor_x = nx;
            }
            if let Some(ny) = params.get("y").and_then(Value::as_f64) {
                tab.cursor_y = ny;
            }
            (tab.cursor_x, tab.cursor_y, Arc::clone(&tab.conn))
        };
        conn.send_command(
            "Input.dispatchMouseEvent",
            json!({
                "type": "mouseWheel",
                "x": x,
                "y": y,
                "deltaX": delta_x,
                "deltaY": delta_y,
                "modifiers": modifiers,
            }),
        )
        .await?;
        Ok(json!({ "ok": true, "positioned": true }))
    }

    pub async fn keypress(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let raw_key = params
            .get("key")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing required 'key' parameter".to_owned())?;
        let conn = self.resolve_tab_conn(&page_id).await?;
        let parsed = parse_key_chord(raw_key);

        let mut down_params = json!({
            "type": if parsed.text.is_some() && parsed.modifiers == 0 { "keyDown" } else { "rawKeyDown" },
            "key": parsed.key,
            "code": parsed.code,
            "windowsVirtualKeyCode": parsed.vk_code,
            "nativeVirtualKeyCode": parsed.vk_code,
            "modifiers": parsed.modifiers,
        });
        if let Some(ref txt) = parsed.text
            && let Some(obj) = down_params.as_object_mut()
        {
            obj.insert("text".to_owned(), json!(txt));
            obj.insert("unmodifiedText".to_owned(), json!(txt));
        }
        conn.send_command("Input.dispatchKeyEvent", down_params)
            .await?;

        if let Some(ref txt) = parsed.text
            && parsed.modifiers != 0
            && (parsed.modifiers & (2 | 4)) == 0
        {
            let _ = conn
                .send_command(
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": "char",
                        "text": txt,
                        "unmodifiedText": txt,
                        "key": parsed.key,
                        "code": parsed.code,
                        "modifiers": parsed.modifiers,
                    }),
                )
                .await;
        }

        conn.send_command(
            "Input.dispatchKeyEvent",
            json!({
                "type": "keyUp",
                "key": parsed.key,
                "code": parsed.code,
                "windowsVirtualKeyCode": parsed.vk_code,
                "nativeVirtualKeyCode": parsed.vk_code,
                "modifiers": parsed.modifiers,
            }),
        )
        .await?;

        Ok(json!({ "ok": true, "pressed": raw_key }))
    }

    pub async fn keyboard_insert_text(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let text = params.get("text").and_then(Value::as_str).unwrap_or("");
        let conn = self.resolve_tab_conn(&page_id).await?;
        if !text.is_empty() {
            conn.send_command("Input.insertText", json!({ "text": text }))
                .await?;
        }
        Ok(json!({ "ok": true, "inserted": text.len() }))
    }

    pub async fn zoom(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let direction = params.get("direction").and_then(Value::as_str);
        let explicit_level = params.get("zoomLevel").and_then(Value::as_f64);

        let (conn, new_level, display_json) = {
            let mut guard = self.state.lock().await;
            let tab = guard
                .tabs
                .get_mut(&page_id)
                .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
            if let Some(lvl) = explicit_level {
                tab.zoom_level = lvl.clamp(MIN_ZOOM_LEVEL, MAX_ZOOM_LEVEL);
                tab.site_has_zoom = tab.zoom_level.abs() > f64::EPSILON;
            } else {
                match direction {
                    Some("in") => {
                        tab.zoom_level = (tab.zoom_level + 0.5).min(MAX_ZOOM_LEVEL);
                        tab.site_has_zoom = true;
                    }
                    Some("out") => {
                        tab.zoom_level = (tab.zoom_level - 0.5).max(MIN_ZOOM_LEVEL);
                        tab.site_has_zoom = true;
                    }
                    Some("reset") => {
                        tab.zoom_level = 0.0;
                        tab.site_has_zoom = false;
                    }
                    _ => {}
                }
            }
            (
                Arc::clone(&tab.conn),
                tab.zoom_level,
                Self::site_display_json(tab),
            )
        };

        let factor = zoom_factor_from_level(new_level);
        let _ = conn
            .send_command(
                "Emulation.setPageScaleFactor",
                json!({ "pageScaleFactor": factor }),
            )
            .await;

        Ok(display_json)
    }

    pub async fn site_display(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let guard = self.state.lock().await;
        let tab = guard
            .tabs
            .get(&page_id)
            .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
        Ok(Self::site_display_json(tab))
    }

    pub async fn set_site_color_scheme(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let scheme = params
            .get("colorScheme")
            .and_then(Value::as_str)
            .filter(|&s| s == "light" || s == "dark")
            .map(str::to_owned);
        let (conn, display_json) = {
            let mut guard = self.state.lock().await;
            let tab = guard
                .tabs
                .get_mut(&page_id)
                .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
            tab.color_scheme = scheme.clone();
            (Arc::clone(&tab.conn), Self::site_display_json(tab))
        };
        let features = match scheme {
            Some(val) => json!([{ "name": "prefers-color-scheme", "value": val }]),
            None => json!([]),
        };
        let _ = conn
            .send_command(
                "Emulation.setEmulatedMedia",
                json!({ "features": features }),
            )
            .await;
        Ok(display_json)
    }

    pub async fn resize(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let width = params
            .get("width")
            .or_else(|| params.get("viewportWidth"))
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v >= 160)
            .ok_or_else(|| "missing or invalid 'width' parameter".to_owned())?;
        let height = params
            .get("height")
            .or_else(|| params.get("viewportHeight"))
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v >= 120)
            .ok_or_else(|| "missing or invalid 'height' parameter".to_owned())?;
        let device_scale_factor = params
            .get("deviceScaleFactor")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v > 0.0 && *v <= 4.0)
            .unwrap_or(1.0);
        let mobile = params
            .get("mobile")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let conn = {
            let mut guard = self.state.lock().await;
            let tab = guard
                .tabs
                .get_mut(&page_id)
                .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
            tab.viewport = TabViewportState {
                width,
                height,
                device_scale_factor,
                mobile,
            };
            Arc::clone(&tab.conn)
        };

        conn.send_command(
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": width,
                "height": height,
                "deviceScaleFactor": device_scale_factor,
                "mobile": mobile,
            }),
        )
        .await?;

        Ok(json!({
            "ok": true,
            "width": width,
            "height": height,
            "deviceScaleFactor": device_scale_factor,
            "mobile": mobile,
        }))
    }

    pub async fn find_in_page(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let forward = params
            .get("forward")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let (query, conn) = {
            let mut guard = self.state.lock().await;
            let tab = guard
                .tabs
                .get_mut(&page_id)
                .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
            let q = params
                .get("text")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| tab.last_find_query.clone())
                .unwrap_or_default();
            if !q.is_empty() {
                tab.last_find_query = Some(q.clone());
            }
            (q, Arc::clone(&tab.conn))
        };
        if query.is_empty() {
            return Ok(json!({ "activeMatchOrdinal": 0, "matches": 0 }));
        }

        let query_json = serde_json::to_string(&query).unwrap_or_else(|_| "\"\"".to_owned());
        let backwards = !forward;
        let expr = format!(
            "(() => {{ const q = {query_json}; const found = window.find(q, false, {backwards}, true, false, false, false); const text = document.body ? (document.body.innerText || '') : ''; const lower = text.toLowerCase(); const needle = q.toLowerCase(); let count = 0; if (needle) {{ let pos = 0; while ((pos = lower.indexOf(needle, pos)) !== -1) {{ count += 1; pos += needle.length; }} }} return JSON.stringify({{ activeMatchOrdinal: found ? 1 : 0, matches: count }}); }})()"
        );
        let res = conn
            .send_command(
                "Runtime.evaluate",
                json!({ "expression": expr, "returnByValue": true }),
            )
            .await?;
        let raw = res
            .get("result")
            .and_then(|r| r.get("value"))
            .and_then(Value::as_str)
            .unwrap_or("{\"activeMatchOrdinal\":0,\"matches\":0}");
        let parsed: Value = serde_json::from_str(raw)
            .unwrap_or_else(|_| json!({ "activeMatchOrdinal": 0, "matches": 0 }));
        Ok(parsed)
    }

    pub async fn stop_find_in_page(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let conn = {
            let mut guard = self.state.lock().await;
            let tab = guard
                .tabs
                .get_mut(&page_id)
                .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
            tab.last_find_query = None;
            Arc::clone(&tab.conn)
        };
        let _ = conn
            .send_command(
                "Runtime.evaluate",
                json!({
                    "expression": "window.getSelection && window.getSelection().removeAllRanges()",
                    "returnByValue": true
                }),
            )
            .await;
        Ok(json!({ "ok": true }))
    }

    pub async fn screencast_start(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let format = match params.get("format").and_then(Value::as_str) {
            Some("png") => "png",
            _ => "jpeg",
        };
        let quality = params
            .get("quality")
            .and_then(Value::as_u64)
            .map(|q| q.clamp(10, 100))
            .unwrap_or(70);
        let max_width = params
            .get("maxWidth")
            .and_then(Value::as_u64)
            .unwrap_or(1920);
        let max_height = params
            .get("maxHeight")
            .and_then(Value::as_u64)
            .unwrap_or(1080);
        let every_nth_frame = params
            .get("everyNthFrame")
            .and_then(Value::as_u64)
            .unwrap_or(1);

        if let (Some(vw), Some(vh)) = (
            params.get("viewportWidth").and_then(Value::as_u64),
            params.get("viewportHeight").and_then(Value::as_u64),
        ) && vw >= 160
            && vh >= 120
        {
            let _ = self
                .resize(json!({
                    "pageId": page_id,
                    "width": vw,
                    "height": vh,
                    "deviceScaleFactor": params.get("deviceScaleFactor").cloned().unwrap_or_else(|| json!(1.0)),
                    "mobile": params.get("mobile").cloned().unwrap_or(Value::Bool(false)),
                }))
                .await;
        }

        let subscription_id = format!("sc-{}", Uuid::new_v4().simple());
        let conn = {
            let mut guard = self.state.lock().await;
            let tab = guard
                .tabs
                .get_mut(&page_id)
                .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
            tab.screencast_active = true;
            tab.screencast_format = format.to_owned();
            tab.screencast_subscription_id = Some(subscription_id.clone());
            let c = Arc::clone(&tab.conn);
            guard
                .screencast_subs
                .insert(subscription_id.clone(), page_id.clone());
            c
        };

        conn.send_command(
            "Page.startScreencast",
            json!({
                "format": format,
                "quality": quality,
                "maxWidth": max_width,
                "maxHeight": max_height,
                "everyNthFrame": every_nth_frame,
            }),
        )
        .await?;

        let tab = self.refresh_tab_metadata(&page_id).await?;
        Ok(json!({
            "ok": true,
            "subscriptionId": subscription_id,
            "browserPageId": page_id,
            "format": format,
            "tab": tab,
        }))
    }

    pub async fn screencast_stop(&self, params: Value) -> Result<Value, String> {
        let page_id = self.resolve_page_id_or_subscription(&params).await?;
        let conn = {
            let mut guard = self.state.lock().await;
            let (conn, sub_id) = {
                let tab = guard.tabs.get_mut(&page_id).ok_or_else(|| {
                    format!("browser_tab_not_found: tab '{page_id}' does not exist")
                })?;
                tab.screencast_active = false;
                (Arc::clone(&tab.conn), tab.screencast_subscription_id.take())
            };
            if let Some(sub_id) = sub_id {
                guard.screencast_subs.remove(&sub_id);
            }
            conn
        };
        let _ = conn.send_command("Page.stopScreencast", json!({})).await;
        Ok(json!({ "ok": true, "stopped": true }))
    }

    pub async fn screencast_ack(&self, params: Value) -> Result<Value, String> {
        let page_id = self.resolve_page_id_or_subscription(&params).await?;
        let seq = params.get("seq").and_then(Value::as_u64).unwrap_or(0);
        let (conn, session_id) = {
            let guard = self.state.lock().await;
            let tab = guard
                .tabs
                .get(&page_id)
                .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
            let sid = params
                .get("sessionId")
                .and_then(Value::as_i64)
                .or(tab.last_cdp_screencast_session_id);
            (Arc::clone(&tab.conn), sid)
        };
        if let Some(sid) = session_id {
            let _ = conn
                .send_command("Page.screencastFrameAck", json!({ "sessionId": sid }))
                .await;
        }
        Ok(json!({ "ok": true, "seq": seq }))
    }

    pub async fn capture_screenshot(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let prefer_screencast = params
            .get("preferScreencast")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let quality = params
            .get("quality")
            .and_then(Value::as_u64)
            .map(|q| q.clamp(10, 100))
            .unwrap_or(70);

        let (conn, viewport, zoom_level, screencast_active, default_format) = {
            let guard = self.state.lock().await;
            let tab = guard
                .tabs
                .get(&page_id)
                .ok_or_else(|| format!("browser_tab_not_found: tab '{page_id}' does not exist"))?;
            (
                Arc::clone(&tab.conn),
                tab.viewport.clone(),
                tab.zoom_level,
                tab.screencast_active,
                tab.screencast_format.clone(),
            )
        };
        let format = match params.get("format").and_then(Value::as_str) {
            Some("png") => "png",
            Some("jpeg") => "jpeg",
            _ if default_format == "png" => "png",
            _ => "jpeg",
        };

        if prefer_screencast
            && screencast_active
            && let Some(frame) = conn.poll_screencast_frame(Duration::from_millis(25)).await
        {
            {
                let mut guard = self.state.lock().await;
                if let Some(tab) = guard.tabs.get_mut(&page_id) {
                    tab.last_cdp_screencast_session_id = Some(frame.cdp_session_id);
                }
            }
            let _ = conn
                .send_command(
                    "Page.screencastFrameAck",
                    json!({ "sessionId": frame.cdp_session_id }),
                )
                .await;
            return Ok(json!({
                "data": frame.data,
                "format": frame.format,
                "seq": frame.seq,
                "metadata": frame.metadata,
                "deviceWidth": viewport.width,
                "deviceHeight": viewport.height,
                "pageScaleFactor": viewport.device_scale_factor,
                "mobile": viewport.mobile,
                "zoomFactor": zoom_factor_from_level(zoom_level),
                "timestamp": frame.timestamp_ms,
            }));
        }

        let mut cdp_params = json!({
            "format": format,
            "fromSurface": true,
        });
        if format == "jpeg"
            && let Some(obj) = cdp_params.as_object_mut()
        {
            obj.insert("quality".to_owned(), json!(quality));
        }
        if let Some(clip) = params.get("clip").filter(|v| v.is_object())
            && let Some(obj) = cdp_params.as_object_mut()
        {
            obj.insert("clip".to_owned(), clip.clone());
        }

        let res = conn
            .send_command("Page.captureScreenshot", cdp_params)
            .await?;
        let data = res
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "CDP Page.captureScreenshot returned no image data".to_owned())?;

        Ok(json!({
            "data": data,
            "format": format,
            "deviceWidth": viewport.width,
            "deviceHeight": viewport.height,
            "pageScaleFactor": viewport.device_scale_factor,
            "mobile": viewport.mobile,
            "zoomFactor": zoom_factor_from_level(zoom_level),
            "timestamp": now_ms(),
        }))
    }

    pub async fn print_pdf(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let landscape = params
            .get("landscape")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let print_background = params
            .get("printBackground")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let conn = self.resolve_tab_conn(&page_id).await?;
        let res = conn
            .send_command(
                "Page.printToPDF",
                json!({
                    "landscape": landscape,
                    "printBackground": print_background,
                }),
            )
            .await?;
        let b64 = res
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "CDP Page.printToPDF returned no PDF data".to_owned())?;
        let pdf_bytes = base64_decode(b64)?;

        let prints_dir = self.prints_root();
        tokio::fs::create_dir_all(&prints_dir)
            .await
            .map_err(|e| format!("failed to create print temp dir: {e}"))?;
        let print_id = format!("pdf-{}", Uuid::new_v4().simple());
        let file_path = prints_dir.join(format!("{print_id}.pdf"));
        tokio::fs::write(&file_path, &pdf_bytes)
            .await
            .map_err(|e| format!("failed to write temporary print PDF: {e}"))?;
        let size = pdf_bytes.len() as u64;

        {
            let mut guard = self.state.lock().await;
            guard.prints.insert(
                print_id.clone(),
                PrintPdfEntry {
                    path: file_path.clone(),
                    size,
                    created_at_ms: now_ms(),
                },
            );
        }

        let include_inline = params
            .get("inlineData")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        Ok(json!({
            "ok": true,
            "printId": print_id,
            "size": size,
            "path": file_path.display().to_string(),
            "data": if include_inline { json!(b64) } else { Value::Null },
        }))
    }

    pub async fn read_print_pdf(&self, params: Value) -> Result<Value, String> {
        let print_id = params
            .get("printId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "missing required 'printId' parameter".to_owned())?;
        let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0);
        let chunk_limit = params
            .get("maxBytes")
            .and_then(Value::as_u64)
            .and_then(|v| usize::try_from(v).ok())
            .map(|v| v.clamp(1024, PRINT_PDF_CHUNK_BYTES))
            .unwrap_or(PRINT_PDF_CHUNK_BYTES);

        let (path, total_size) = {
            let guard = self.state.lock().await;
            let entry = guard
                .prints
                .get(print_id)
                .ok_or_else(|| format!("print PDF '{print_id}' not found or already released"))?;
            (entry.path.clone(), entry.size)
        };

        let bytes = tokio::fs::read(&path)
            .await
            .map_err(|e| format!("failed reading print PDF '{print_id}': {e}"))?;
        let start = usize::try_from(offset)
            .unwrap_or(bytes.len())
            .min(bytes.len());
        let end = start.saturating_add(chunk_limit).min(bytes.len());
        let slice = &bytes[start..end];
        let eof = end >= bytes.len();

        if eof {
            let _ = self.release_print_pdf(json!({ "printId": print_id })).await;
        }

        Ok(json!({
            "data": base64_encode(slice),
            "offset": start,
            "bytesRead": slice.len(),
            "size": total_size,
            "eof": eof,
            "mimeType": "application/pdf",
        }))
    }

    pub async fn release_print_pdf(&self, params: Value) -> Result<Value, String> {
        let print_id = params
            .get("printId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "missing required 'printId' parameter".to_owned())?;
        let removed = {
            let mut guard = self.state.lock().await;
            guard.prints.remove(print_id)
        };
        if let Some(entry) = removed {
            let _ = tokio::fs::remove_file(&entry.path).await;
            Ok(json!({ "ok": true, "released": true, "createdAtMs": entry.created_at_ms }))
        } else {
            Ok(json!({ "ok": true, "released": false }))
        }
    }

    async fn fetch_image_bytes(&self, url: &str) -> Result<(String, Vec<u8>), String> {
        let safe_url = validate_browser_url(url).map_err(|e| e.to_string())?;
        let resp = self
            .http_client
            .get(&safe_url)
            .send()
            .await
            .map_err(|e| format!("failed to fetch image '{safe_url}': {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "image request returned HTTP {}",
                resp.status().as_u16()
            ));
        }
        let mime = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("application/octet-stream")
            .to_owned();
        if let Some(content_len) = resp.content_length()
            && content_len > MAX_DOWNLOAD_IMAGE_BYTES as u64
        {
            return Err(format!(
                "image exceeds max allowed size ({content_len} bytes)"
            ));
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("failed reading image body: {e}"))?;
        if bytes.len() > MAX_DOWNLOAD_IMAGE_BYTES {
            return Err(format!(
                "image exceeds max allowed size ({} bytes)",
                bytes.len()
            ));
        }
        Ok((mime, bytes.to_vec()))
    }

    pub async fn save_image(&self, params: Value) -> Result<Value, String> {
        let url = params
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing required 'url' parameter".to_owned())?;
        let (mime, bytes) = self.fetch_image_bytes(url).await?;
        let ext = match mime.as_str() {
            "image/png" => "png",
            "image/jpeg" | "image/jpg" => "jpg",
            "image/webp" => "webp",
            "image/gif" => "gif",
            "image/svg+xml" => "svg",
            _ => "bin",
        };
        let dir = self.saved_images_root();
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(|e| format!("failed creating image destination dir: {e}"))?;
        let filename = format!("harpia-image-{}.{ext}", Uuid::new_v4().simple());
        let dest = dir.join(filename);
        tokio::fs::write(&dest, &bytes)
            .await
            .map_err(|e| format!("failed saving image: {e}"))?;
        Ok(json!({
            "ok": true,
            "path": dest.display().to_string(),
            "size": bytes.len(),
            "mimeType": mime,
        }))
    }

    pub async fn read_image(&self, params: Value) -> Result<Value, String> {
        let url = params
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing required 'url' parameter".to_owned())?;
        let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0);
        let safe_url = validate_browser_url(url).map_err(|e| e.to_string())?;

        let cached = {
            let guard = self.state.lock().await;
            guard
                .cached_images
                .get(&safe_url)
                .map(|c| (c.mime_type.clone(), c.bytes.clone()))
        };
        let (mime_type, bytes) = match cached {
            Some(pair) => pair,
            None => {
                let pair = self.fetch_image_bytes(&safe_url).await?;
                let mut guard = self.state.lock().await;
                if guard.cached_images.len() > 32 {
                    guard.cached_images.clear();
                }
                guard.cached_images.insert(
                    safe_url.clone(),
                    CachedImageEntry {
                        mime_type: pair.0.clone(),
                        bytes: pair.1.clone(),
                    },
                );
                pair
            }
        };

        let start = usize::try_from(offset)
            .unwrap_or(bytes.len())
            .min(bytes.len());
        let end = start
            .saturating_add(IMAGE_READ_CHUNK_BYTES)
            .min(bytes.len());
        let slice = &bytes[start..end];
        if end >= bytes.len() {
            let mut guard = self.state.lock().await;
            guard.cached_images.remove(&safe_url);
        }

        Ok(json!({
            "mimeType": mime_type,
            "size": bytes.len(),
            "data": base64_encode(slice),
        }))
    }

    pub async fn drop_files(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let x = params
            .get("x")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .round() as i64;
        let y = params
            .get("y")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .round() as i64;
        let files: Vec<String> = params
            .get("files")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        item.as_str()
                            .or_else(|| item.get("path").and_then(Value::as_str))
                            .map(str::to_owned)
                    })
                    .filter(|p| !p.is_empty() && Path::new(p).is_file())
                    .collect()
            })
            .unwrap_or_default();
        if files.is_empty() {
            return Err("dropFiles requires at least one existing local file path".to_owned());
        }

        let conn = self.resolve_tab_conn(&page_id).await?;
        let _ = conn
            .send_command("DOM.getDocument", json!({ "depth": 1 }))
            .await;
        let loc = conn
            .send_command(
                "DOM.getNodeForLocation",
                json!({ "x": x, "y": y, "includeUserAgentShadowDOM": false }),
            )
            .await?;
        let backend_node_id = loc
            .get("backendNodeId")
            .and_then(Value::as_i64)
            .ok_or_else(|| "no DOM node found at drop coordinates".to_owned())?;

        conn.send_command(
            "DOM.setFileInputFiles",
            json!({
                "files": files,
                "backendNodeId": backend_node_id,
            }),
        )
        .await?;

        Ok(json!({ "ok": true, "uploaded": files.len() }))
    }

    pub async fn grab_at_point(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let x = params
            .get("x")
            .and_then(Value::as_f64)
            .ok_or_else(|| "missing required 'x' coordinate".to_owned())?
            .round() as i64;
        let y = params
            .get("y")
            .and_then(Value::as_f64)
            .ok_or_else(|| "missing required 'y' coordinate".to_owned())?
            .round() as i64;
        let conn = self.resolve_tab_conn(&page_id).await?;
        let _ = conn
            .send_command("DOM.getDocument", json!({ "depth": 1 }))
            .await;
        let loc = conn
            .send_command(
                "DOM.getNodeForLocation",
                json!({ "x": x, "y": y, "includeUserAgentShadowDOM": false }),
            )
            .await?;
        let backend_node_id = loc
            .get("backendNodeId")
            .and_then(Value::as_i64)
            .ok_or_else(|| "no DOM node found at coordinates".to_owned())?;
        let node_id = loc.get("nodeId").and_then(Value::as_i64);

        let outer_html = conn
            .send_command(
                "DOM.getOuterHTML",
                json!({ "backendNodeId": backend_node_id }),
            )
            .await
            .ok()
            .and_then(|v| {
                v.get("outerHTML")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .unwrap_or_default();

        let described = conn
            .send_command(
                "DOM.describeNode",
                json!({ "backendNodeId": backend_node_id, "depth": 0 }),
            )
            .await
            .ok();
        let tag_name = described
            .as_ref()
            .and_then(|d| d.get("node"))
            .and_then(|n| n.get("nodeName"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let attributes = parse_cdp_dom_attributes(
            described
                .as_ref()
                .and_then(|d| d.get("node"))
                .and_then(|n| n.get("attributes"))
                .and_then(Value::as_array),
        );

        let box_rect = conn
            .send_command(
                "DOM.getBoxModel",
                json!({ "backendNodeId": backend_node_id }),
            )
            .await
            .ok()
            .and_then(|bm| extract_box_model_rect(&bm))
            .unwrap_or_else(|| json!({ "x": x, "y": y, "width": 0, "height": 0 }));

        Ok(json!({
            "ok": true,
            "nodeId": node_id,
            "backendNodeId": backend_node_id,
            "tagName": tag_name,
            "outerHtml": outer_html,
            "attributes": attributes,
            "box": box_rect,
        }))
    }

    pub async fn get_cookies(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let conn = self.resolve_tab_conn(&page_id).await?;
        let mut cdp_params = json!({});
        if let Some(url) = params.get("url").and_then(Value::as_str) {
            let safe = validate_browser_url(url).map_err(|e| e.to_string())?;
            cdp_params = json!({ "urls": [safe] });
        } else if let Some(urls) = params.get("urls").and_then(Value::as_array) {
            let mut safe_urls = Vec::new();
            for item in urls {
                if let Some(u) = item.as_str() {
                    safe_urls.push(validate_browser_url(u).map_err(|e| e.to_string())?);
                }
            }
            if !safe_urls.is_empty() {
                cdp_params = json!({ "urls": safe_urls });
            }
        }
        let res = conn.send_command("Network.getCookies", cdp_params).await?;
        let cookies = res.get("cookies").cloned().unwrap_or_else(|| json!([]));
        Ok(json!({ "cookies": cookies }))
    }

    pub async fn set_cookies(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let cookies = collect_cookie_payloads(&params)?;
        let conn = self.resolve_tab_conn(&page_id).await?;
        conn.send_command("Network.setCookies", json!({ "cookies": cookies }))
            .await?;
        Ok(json!({ "ok": true, "success": true, "count": cookies.len() }))
    }

    pub async fn import_cookies(&self, params: Value) -> Result<Value, String> {
        let page_id = match params
            .get("pageId")
            .or_else(|| params.get("page"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(id) => id.to_owned(),
            None => {
                let guard = self.state.lock().await;
                guard.active_tab_id.clone().ok_or_else(|| {
                    "browser_no_tab: open a browser tab before importing cookies".to_owned()
                })?
            }
        };
        let cookies = collect_cookie_payloads(&params)?;
        let conn = self.resolve_tab_conn(&page_id).await?;
        conn.send_command("Network.setCookies", json!({ "cookies": cookies }))
            .await?;
        Ok(json!({
            "ok": true,
            "imported": cookies.len(),
            "skipped": 0,
            "summary": {
                "importedCount": cookies.len(),
                "skippedCount": 0,
            }
        }))
    }

    pub async fn clear_cookies(&self, params: Value) -> Result<Value, String> {
        let page_id = match params
            .get("pageId")
            .or_else(|| params.get("page"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(id) => id.to_owned(),
            None => {
                let guard = self.state.lock().await;
                match guard.active_tab_id.clone() {
                    Some(id) => id,
                    None => return Ok(json!({ "ok": true, "cleared": false })),
                }
            }
        };
        let conn = self.resolve_tab_conn(&page_id).await?;
        conn.send_command("Network.clearBrowserCookies", json!({}))
            .await?;
        Ok(json!({ "ok": true, "cleared": true }))
    }

    pub async fn certificate_proceed(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let conn = self.resolve_tab_conn(&page_id).await?;
        let _ = conn.send_command("Security.enable", json!({})).await;
        conn.send_command(
            "Security.setIgnoreCertificateErrors",
            json!({ "ignore": true }),
        )
        .await?;
        if params
            .get("reload")
            .and_then(Value::as_bool)
            .unwrap_or(true)
        {
            let _ = conn
                .send_command("Page.reload", json!({ "ignoreCache": true }))
                .await;
        }
        Ok(json!({ "ok": true, "reason": "proceeded" }))
    }

    pub async fn add_word_to_dictionary(&self, params: Value) -> Result<Value, String> {
        let word = params
            .get("word")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.contains('\n') && !s.contains('\r'))
            .ok_or_else(|| "missing or invalid 'word' parameter".to_owned())?;
        let dict_path = self.custom_dictionary_path();
        if let Some(parent) = dict_path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("failed creating dictionary directory: {e}"))?;
        }
        let existing = tokio::fs::read_to_string(&dict_path)
            .await
            .unwrap_or_default();
        let mut words: Vec<String> = existing
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(str::to_owned)
            .collect();
        if !words.iter().any(|w| w.eq_ignore_ascii_case(word)) {
            words.push(word.to_owned());
            let mut content = words.join("\n");
            content.push('\n');
            tokio::fs::write(&dict_path, content)
                .await
                .map_err(|e| format!("failed persisting custom dictionary: {e}"))?;
        }
        Ok(json!({ "ok": true, "word": word }))
    }

    pub async fn replace_misspelling(&self, params: Value) -> Result<Value, String> {
        let page_id = require_page_id(&params)?;
        let word = params
            .get("word")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing required 'word' parameter".to_owned())?;
        let conn = self.resolve_tab_conn(&page_id).await?;
        conn.send_command("Input.insertText", json!({ "text": word }))
            .await?;
        Ok(json!({ "ok": true, "word": word }))
    }

    async fn resolve_page_id_or_subscription(&self, params: &Value) -> Result<String, String> {
        if let Some(pid) = params
            .get("pageId")
            .or_else(|| params.get("page"))
            .or_else(|| params.get("browserPageId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Ok(pid.to_owned());
        }
        if let Some(sub_id) = params
            .get("subscriptionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let guard = self.state.lock().await;
            if let Some(pid) = guard.screencast_subs.get(sub_id) {
                return Ok(pid.clone());
            }
        }
        Err("missing required 'pageId' or valid 'subscriptionId' parameter".to_owned())
    }
}

// ---------------------------------------------------------------------------
// Helpers for Chrome startup, key chords, mouse modifiers, DOM & cookies
// ---------------------------------------------------------------------------

async fn read_devtools_ws_from_stderr_or_file(
    stderr: tokio::process::ChildStderr,
    user_data_dir: &Path,
) -> Result<String, String> {
    let mut reader = BufReader::new(stderr);
    let mut line = String::new();
    let active_port_file = user_data_dir.join("DevToolsActivePort");

    loop {
        line.clear();
        match timeout(Duration::from_millis(500), reader.read_line(&mut line)).await {
            Ok(Ok(0)) => {
                // Stderr closed; try DevToolsActivePort fallback once.
                if let Some(ws) = read_devtools_active_port_file(&active_port_file).await {
                    return Ok(ws);
                }
                return Err("Chromium exited before publishing DevTools WebSocket URL".to_owned());
            }
            Ok(Ok(_)) => {
                if let Some(ws_url) = parse_devtools_ws_line(&line) {
                    // Drain remaining stderr in background so pipe never fills.
                    tokio::spawn(async move {
                        let mut sink = String::new();
                        while let Ok(n) = reader.read_line(&mut sink).await {
                            if n == 0 {
                                break;
                            }
                            sink.clear();
                        }
                    });
                    return Ok(ws_url);
                }
            }
            Ok(Err(e)) => {
                return Err(format!("failed reading Chromium stderr: {e}"));
            }
            Err(_) => {
                if let Some(ws) = read_devtools_active_port_file(&active_port_file).await {
                    tokio::spawn(async move {
                        let mut sink = String::new();
                        while let Ok(n) = reader.read_line(&mut sink).await {
                            if n == 0 {
                                break;
                            }
                            sink.clear();
                        }
                    });
                    return Ok(ws);
                }
            }
        }
    }
}

async fn read_devtools_active_port_file(path: &Path) -> Option<String> {
    let content = tokio::fs::read_to_string(path).await.ok()?;
    let mut lines = content.lines();
    let port: u16 = lines.next()?.trim().parse().ok()?;
    let ws_path = lines.next()?.trim();
    if port == 0 || !ws_path.starts_with('/') {
        return None;
    }
    Some(format!("ws://127.0.0.1:{port}{ws_path}"))
}

fn require_page_id(params: &Value) -> Result<String, String> {
    params
        .get("pageId")
        .or_else(|| params.get("page"))
        .or_else(|| params.get("browserPageId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "missing required 'pageId' parameter".to_owned())
}

fn parse_mouse_modifiers(raw: Option<&Value>) -> i32 {
    let mut mask = 0i32;
    let Some(arr) = raw.and_then(Value::as_array) else {
        return 0;
    };
    for item in arr {
        if let Some(name) = item.as_str() {
            match name.to_ascii_lowercase().as_str() {
                "alt" => mask |= 1,
                "ctrl" | "control" => mask |= 2,
                "meta" | "cmd" | "command" => mask |= 4,
                "shift" => mask |= 8,
                _ => {}
            }
        }
    }
    mask
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedKeyChord {
    key: String,
    code: String,
    vk_code: i32,
    modifiers: i32,
    text: Option<String>,
}

fn parse_key_chord(raw: &str) -> ParsedKeyChord {
    let mut modifiers = 0i32;
    let parts: Vec<&str> = raw.split('+').collect();
    let base_key = if parts.len() > 1 {
        for &m in &parts[..parts.len() - 1] {
            match m.trim().to_ascii_lowercase().as_str() {
                "alt" | "option" => modifiers |= 1,
                "ctrl" | "control" => modifiers |= 2,
                "meta" | "cmd" | "command" | "super" => modifiers |= 4,
                "shift" => modifiers |= 8,
                _ => {}
            }
        }
        parts[parts.len() - 1].trim()
    } else {
        raw.trim()
    };

    let (key, code, vk_code, text) = match base_key {
        "Enter" | "Return" => ("Enter", "Enter", 13, Some("\r".to_owned())),
        "Tab" => ("Tab", "Tab", 9, None),
        "Backspace" => ("Backspace", "Backspace", 8, None),
        "Escape" | "Esc" => ("Escape", "Escape", 27, None),
        "Delete" => ("Delete", "Delete", 46, None),
        "Insert" => ("Insert", "Insert", 45, None),
        "Home" => ("Home", "Home", 36, None),
        "End" => ("End", "End", 35, None),
        "PageUp" => ("PageUp", "PageUp", 33, None),
        "PageDown" => ("PageDown", "PageDown", 34, None),
        "ArrowLeft" | "Left" => ("ArrowLeft", "ArrowLeft", 37, None),
        "ArrowUp" | "Up" => ("ArrowUp", "ArrowUp", 38, None),
        "ArrowRight" | "Right" => ("ArrowRight", "ArrowRight", 39, None),
        "ArrowDown" | "Down" => ("ArrowDown", "ArrowDown", 40, None),
        "Space" | " " => (" ", "Space", 32, Some(" ".to_owned())),
        other => {
            let mut chars = other.chars();
            if let (Some(ch), None) = (chars.next(), chars.next()) {
                let vk = i32::from(ch.to_ascii_uppercase() as u8);
                let code_str = if ch.is_ascii_alphabetic() {
                    format!("Key{}", ch.to_ascii_uppercase())
                } else if ch.is_ascii_digit() {
                    format!("Digit{ch}")
                } else {
                    other.to_owned()
                };
                return ParsedKeyChord {
                    key: other.to_owned(),
                    code: code_str,
                    vk_code: vk,
                    modifiers,
                    text: Some(other.to_owned()),
                };
            }
            (other, other, 0, None)
        }
    };

    ParsedKeyChord {
        key: key.to_owned(),
        code: code.to_owned(),
        vk_code,
        modifiers,
        text,
    }
}

fn parse_cdp_dom_attributes(attrs: Option<&Vec<Value>>) -> Value {
    let mut map = serde_json::Map::new();
    if let Some(list) = attrs {
        for pair in list.as_chunks::<2>().0 {
            if let (Some(k), Some(v)) = (pair[0].as_str(), pair[1].as_str()) {
                map.insert(k.to_owned(), json!(v));
            }
        }
    }
    Value::Object(map)
}

fn extract_box_model_rect(box_model: &Value) -> Option<Value> {
    let model = box_model.get("model")?;
    let quad = model
        .get("border")
        .or_else(|| model.get("content"))
        .and_then(Value::as_array)?;
    if quad.len() < 8 {
        return None;
    }
    let x1 = quad[0].as_f64()?;
    let y1 = quad[1].as_f64()?;
    let x2 = quad[2].as_f64()?;
    let y3 = quad[5].as_f64()?;
    Some(json!({
        "x": x1,
        "y": y1,
        "width": (x2 - x1).max(0.0),
        "height": (y3 - y1).max(0.0),
    }))
}

fn collect_cookie_payloads(params: &Value) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    if let Some(arr) = params.get("cookies").and_then(Value::as_array) {
        for item in arr {
            if let Some(normalized) = normalize_cookie_param(item) {
                out.push(normalized);
            }
        }
    } else if params.get("name").and_then(Value::as_str).is_some()
        && let Some(normalized) = normalize_cookie_param(params)
    {
        out.push(normalized);
    }
    if out.is_empty() {
        return Err("missing valid cookie payload ('cookies' array or 'name'/'value')".to_owned());
    }
    Ok(out)
}

fn normalize_cookie_param(raw: &Value) -> Option<Value> {
    let name = raw.get("name").and_then(Value::as_str)?.trim();
    let value = raw.get("value").and_then(Value::as_str)?;
    if name.is_empty() {
        return None;
    }
    let mut obj = serde_json::Map::new();
    obj.insert("name".to_owned(), json!(name));
    obj.insert("value".to_owned(), json!(value));
    if let Some(url) = raw.get("url").and_then(Value::as_str)
        && validate_browser_url(url).is_ok()
    {
        obj.insert("url".to_owned(), json!(url));
    }
    if let Some(domain) = raw.get("domain").and_then(Value::as_str)
        && !domain.trim().is_empty()
    {
        obj.insert("domain".to_owned(), json!(domain.trim()));
    }
    if let Some(path) = raw.get("path").and_then(Value::as_str) {
        obj.insert("path".to_owned(), json!(path));
    }
    if let Some(secure) = raw.get("secure").and_then(Value::as_bool) {
        obj.insert("secure".to_owned(), json!(secure));
    }
    if let Some(http_only) = raw.get("httpOnly").and_then(Value::as_bool) {
        obj.insert("httpOnly".to_owned(), json!(http_only));
    }
    if let Some(same_site) = raw.get("sameSite").and_then(Value::as_str) {
        let mapped = match same_site.to_ascii_lowercase().as_str() {
            "strict" => "Strict",
            "none" => "None",
            _ => "Lax",
        };
        obj.insert("sameSite".to_owned(), json!(mapped));
    }
    if let Some(expires) = raw.get("expires").and_then(Value::as_f64)
        && expires.is_finite()
        && expires > 0.0
    {
        obj.insert("expires".to_owned(), json!(expires));
    }
    Some(Value::Object(obj))
}

// ---------------------------------------------------------------------------
// Public RPC Dispatcher
// ---------------------------------------------------------------------------

pub async fn dispatch_browser_cdp_rpc(
    bridge: &BrowserCdpBridge,
    method: &str,
    params: Value,
) -> Option<Result<Value, String>> {
    if !BROWSER_CDP_RPC_METHODS.contains(&method) {
        return None;
    }
    let result = match method {
        "browser.cdp.status" => bridge.status().await,
        "browser.cdp.detectBrowsers" => bridge.detect_browsers().await,
        "browser.cdp.tabCreate" => bridge.tab_create(params).await,
        "browser.cdp.tabClose" => bridge.tab_close(params).await,
        "browser.cdp.tabShow" => bridge.tab_show(params).await,
        "browser.cdp.listTabs" => bridge.list_tabs().await,
        "browser.cdp.goto" => bridge.goto(params).await,
        "browser.cdp.reload" => bridge.reload(params).await,
        "browser.cdp.stop" => bridge.stop(params).await,
        "browser.cdp.goBack" => bridge.go_history(params, -1).await,
        "browser.cdp.goForward" => bridge.go_history(params, 1).await,
        "browser.cdp.eval" => bridge.eval(params).await,
        "browser.cdp.mouseMove" => bridge.mouse_move(params).await,
        "browser.cdp.mouseDown" => bridge.mouse_button(params, true).await,
        "browser.cdp.mouseUp" => bridge.mouse_button(params, false).await,
        "browser.cdp.mouseWheel" => bridge.mouse_wheel(params).await,
        "browser.cdp.keypress" => bridge.keypress(params).await,
        "browser.cdp.keyboardInsertText" => bridge.keyboard_insert_text(params).await,
        "browser.cdp.zoom" => bridge.zoom(params).await,
        "browser.cdp.resize" => bridge.resize(params).await,
        "browser.cdp.siteDisplay" => bridge.site_display(params).await,
        "browser.cdp.setSiteColorScheme" => bridge.set_site_color_scheme(params).await,
        "browser.cdp.findInPage" => bridge.find_in_page(params).await,
        "browser.cdp.stopFindInPage" => bridge.stop_find_in_page(params).await,
        "browser.cdp.screencastStart" => bridge.screencast_start(params).await,
        "browser.cdp.screencastStop" => bridge.screencast_stop(params).await,
        "browser.cdp.screencastAck" => bridge.screencast_ack(params).await,
        "browser.cdp.captureScreenshot" => bridge.capture_screenshot(params).await,
        "browser.cdp.printPdf" => bridge.print_pdf(params).await,
        "browser.cdp.readPrintPdf" => bridge.read_print_pdf(params).await,
        "browser.cdp.releasePrintPdf" => bridge.release_print_pdf(params).await,
        "browser.cdp.saveImage" => bridge.save_image(params).await,
        "browser.cdp.readImage" => bridge.read_image(params).await,
        "browser.cdp.dropFiles" => bridge.drop_files(params).await,
        "browser.cdp.grabAtPoint" => bridge.grab_at_point(params).await,
        "browser.cdp.getCookies" => bridge.get_cookies(params).await,
        "browser.cdp.setCookies" => bridge.set_cookies(params).await,
        "browser.cdp.importCookies" => bridge.import_cookies(params).await,
        "browser.cdp.clearCookies" => bridge.clear_cookies(params).await,
        "browser.cdp.certificateProceed" => bridge.certificate_proceed(params).await,
        "browser.cdp.addWordToDictionary" => bridge.add_word_to_dictionary(params).await,
        "browser.cdp.replaceMisspelling" => bridge.replace_misspelling(params).await,
        _ => {
            warn!(method, "unhandled browser CDP RPC method");
            return None;
        }
    };
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_roundtrip_and_invalid_input() -> Result<(), String> {
        for sample in [
            b"".as_slice(),
            b"a".as_slice(),
            b"ab".as_slice(),
            b"abc".as_slice(),
            b"hello harpia cdp!".as_slice(),
            &[0u8, 1, 2, 127, 128, 254, 255],
        ] {
            let encoded = base64_encode(sample);
            let decoded = base64_decode(&encoded)?;
            assert_eq!(decoded, sample);
        }
        assert!(base64_decode("@@@!").is_err());
        Ok(())
    }

    #[test]
    fn loopback_ws_url_guard_rejects_remote_hosts() -> Result<(), String> {
        let ok = parse_loopback_ws_url("ws://127.0.0.1:9222/devtools/browser/abc")?;
        assert_eq!(ok.host, "127.0.0.1");
        assert_eq!(ok.port, 9222);
        assert_eq!(ok.path, "/devtools/browser/abc");

        let v6 = parse_loopback_ws_url("ws://[::1]:9333/devtools/page/1")?;
        assert_eq!(v6.host, "::1");
        assert_eq!(v6.port, 9333);

        for bad in [
            "wss://127.0.0.1:9222/devtools/browser/1",
            "ws://evil.com:9222/devtools/browser/1",
            "ws://169.254.169.254:9222/devtools/browser/1",
            "ws://user:pass@127.0.0.1:9222/devtools/browser/1",
            "ws://127.0.0.1:0/devtools/browser/1",
            "ws://127.0.0.1/devtools/browser/1",
        ] {
            assert!(
                parse_loopback_ws_url(bad).is_err(),
                "expected rejection for {bad}"
            );
        }
        Ok(())
    }

    #[test]
    fn devtools_stderr_parser_and_profile_sanitization() {
        let line = "\nDevTools listening on ws://127.0.0.1:41923/devtools/browser/9e8f-1234\n";
        assert_eq!(
            parse_devtools_ws_line(line).as_deref(),
            Some("ws://127.0.0.1:41923/devtools/browser/9e8f-1234")
        );
        assert_eq!(parse_devtools_ws_line("random stderr line"), None);

        assert_eq!(sanitize_profile_name(Some("../../etc/passwd")), "etcpasswd");
        assert_eq!(sanitize_profile_name(Some("  ")), "default");
        assert_eq!(
            sanitize_profile_name(Some("work_profile-1")),
            "work_profile-1"
        );
    }

    #[test]
    fn key_chord_and_modifier_parsing() {
        let ctrl_a = parse_key_chord("Control+a");
        assert_eq!(ctrl_a.modifiers, 2);
        assert_eq!(ctrl_a.key, "a");
        assert_eq!(ctrl_a.code, "KeyA");

        let enter = parse_key_chord("Enter");
        assert_eq!(enter.modifiers, 0);
        assert_eq!(enter.vk_code, 13);
        assert_eq!(enter.text.as_deref(), Some("\r"));

        assert_eq!(
            parse_mouse_modifiers(Some(&json!(["ctrl", "shift", "alt", "cmd"]))),
            1 | 2 | 4 | 8
        );
    }

    #[tokio::test]
    async fn missing_chromium_binary_returns_actionable_error_never_stub() -> Result<(), String> {
        let tmp = std::env::temp_dir().join(format!("harpia-brw-test-{}", Uuid::new_v4().simple()));
        let bridge = BrowserCdpBridge::with_binary_override(tmp.clone(), None);

        let status = dispatch_browser_cdp_rpc(&bridge, "browser.cdp.status", json!({})).await;
        assert!(matches!(status, Some(Ok(ref v)) if v.get("available") == Some(&json!(false))));

        let created = dispatch_browser_cdp_rpc(
            &bridge,
            "browser.cdp.tabCreate",
            json!({ "url": "https://example.com" }),
        )
        .await;
        match created {
            Some(Err(msg)) => assert_eq!(msg, NO_CHROMIUM_BINARY_ERROR),
            other => {
                let _ = tokio::fs::remove_dir_all(&tmp).await;
                return Err(format!(
                    "expected actionable missing-Chromium error, got {other:?}"
                ));
            }
        }

        // Unknown RPC returns None so dispatcher can fall through.
        assert!(
            dispatch_browser_cdp_rpc(&bridge, "other.method", json!({}))
                .await
                .is_none()
        );

        let _ = tokio::fs::remove_dir_all(&tmp).await;
        Ok(())
    }

    #[tokio::test]
    async fn custom_dictionary_and_print_pdf_chunk_lifecycle() -> Result<(), String> {
        let tmp = std::env::temp_dir().join(format!("harpia-brw-dict-{}", Uuid::new_v4().simple()));
        let bridge = BrowserCdpBridge::with_binary_override(tmp.clone(), None);

        let added = bridge
            .add_word_to_dictionary(json!({ "word": "HarpiaStudio" }))
            .await?;
        assert_eq!(added.get("ok"), Some(&json!(true)));
        let dict_contents = tokio::fs::read_to_string(bridge.custom_dictionary_path())
            .await
            .map_err(|e| e.to_string())?;
        assert!(dict_contents.contains("HarpiaStudio"));

        // Seed a temp PDF entry directly and verify readPrintPdf chunking + release on EOF.
        let print_id = format!("pdf-test-{}", Uuid::new_v4().simple());
        let pdf_path = tmp.join(format!("{print_id}.pdf"));
        tokio::fs::create_dir_all(&tmp)
            .await
            .map_err(|e| e.to_string())?;
        let sample_pdf = b"%PDF-1.4\nharpia test pdf payload\n%%EOF";
        tokio::fs::write(&pdf_path, sample_pdf)
            .await
            .map_err(|e| e.to_string())?;
        {
            let mut guard = bridge.state.lock().await;
            guard.prints.insert(
                print_id.clone(),
                PrintPdfEntry {
                    path: pdf_path.clone(),
                    size: sample_pdf.len() as u64,
                    created_at_ms: now_ms(),
                },
            );
        }

        let chunk = bridge
            .read_print_pdf(json!({ "printId": print_id, "offset": 0 }))
            .await?;
        assert_eq!(chunk.get("eof"), Some(&json!(true)));
        let data_b64 = chunk
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing base64 data".to_owned())?;
        assert_eq!(base64_decode(data_b64)?, sample_pdf);
        assert!(!pdf_path.exists());

        let _ = tokio::fs::remove_dir_all(&tmp).await;
        Ok(())
    }
}
