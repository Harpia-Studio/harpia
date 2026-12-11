use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn apply_no_window(_cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        _cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

const DEV_SIDECAR_PLACEHOLDER_MARKER: &[u8] = b"HARPIA_DEV_SIDECAR_PLACEHOLDER";

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: &'static str,
    pub platform: &'static str,
    pub arch: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub state: &'static str,
    pub installed_path: Option<String>,
    pub bundled_path: Option<String>,
    pub on_path: bool,
    pub version: Option<String>,
}

pub fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
    }
}

pub const ALLOWED_EDITORS: &[&str] = &[
    "code",
    "cursor",
    "zed",
    "subl",
    "windsurf",
    "antigravity",
    "hx",
    "nvim",
    "idea",
    "webstorm",
];

const DEFAULT_EDITOR_PREFERENCE: &[&str] = &[
    "cursor",
    "code",
    "zed",
    "windsurf",
    "antigravity",
    "subl",
    "hx",
    "nvim",
];

const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_CLIPBOARD_IMAGE_BYTES: usize = 32 * 1024 * 1024;
const MAX_NOTIFICATION_FIELD_LEN: usize = 512;

pub fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL must not be empty".to_owned());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("URL must not contain control characters".to_owned());
    }
    let lower = trimmed.to_ascii_lowercase();
    let is_http = lower.starts_with("https://") || lower.starts_with("http://");
    let is_mailto = lower.starts_with("mailto:");
    if !is_http && !is_mailto {
        return Err(
            "unsupported URL scheme: only https://, http://, and mailto: URLs are allowed"
                .to_owned(),
        );
    }
    if is_http && trimmed.chars().any(char::is_whitespace) {
        return Err("HTTP(S) URL must not contain whitespace".to_owned());
    }
    Ok(trimmed.to_owned())
}

pub fn resolve_allowed_editor(requested: Option<&str>) -> Result<&'static str, String> {
    if let Some(raw) = requested {
        let normalized = raw.trim().to_ascii_lowercase();
        if normalized.is_empty() {
            return pick_default_editor();
        }
        return ALLOWED_EDITORS
            .iter()
            .copied()
            .find(|allowed| *allowed == normalized)
            .ok_or_else(|| {
                format!(
                    "unsupported external editor '{}': allowed editors are {}",
                    raw.trim(),
                    ALLOWED_EDITORS.join(", ")
                )
            });
    }
    pick_default_editor()
}

fn pick_default_editor() -> Result<&'static str, String> {
    for env_key in ["VISUAL", "EDITOR"] {
        if let Ok(val) = std::env::var(env_key) {
            let candidate = Path::new(val.trim())
                .file_stem()
                .and_then(|s| s.to_str())
                .map(str::to_ascii_lowercase);
            if let Some(name) = candidate
                && let Some(&allowed) = ALLOWED_EDITORS.iter().find(|&&e| e == name)
                && is_in_path(allowed)
            {
                return Ok(allowed);
            }
        }
    }
    for &editor in DEFAULT_EDITOR_PREFERENCE {
        if is_in_path(editor) {
            return Ok(editor);
        }
    }
    Err(format!(
        "no supported external editor found in PATH (supported: {})",
        ALLOWED_EDITORS.join(", ")
    ))
}

fn is_in_path(bin: &str) -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return true;
        }
        #[cfg(target_os = "windows")]
        {
            for ext in ["exe", "cmd", "bat"] {
                if dir.join(format!("{bin}.{ext}")).is_file() {
                    return true;
                }
            }
        }
    }
    false
}

pub fn sanitize_extensions(extensions: Option<Vec<String>>) -> Vec<String> {
    let Some(list) = extensions else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for raw in list {
        let cleaned: String = raw
            .trim()
            .trim_start_matches("*.")
            .trim_start_matches('.')
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .map(|c| c.to_ascii_lowercase())
            .collect();
        if !cleaned.is_empty() && !out.contains(&cleaned) {
            out.push(cleaned);
        }
    }
    out
}

pub fn is_valid_png(bytes: &[u8]) -> bool {
    bytes.len() >= PNG_MAGIC.len()
        && bytes.len() <= MAX_CLIPBOARD_IMAGE_BYTES
        && bytes.starts_with(PNG_MAGIC)
}

fn resolve_existing_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("path must not be empty".to_owned());
    }
    if trimmed.contains('\0') {
        return Err("path must not contain NUL bytes".to_owned());
    }
    let path = PathBuf::from(trimmed);
    if !path.exists() {
        return Err(format!("path does not exist: {trimmed}"));
    }
    Ok(std::fs::canonicalize(&path).unwrap_or(path))
}

fn resolve_start_dir(default_path: Option<&str>) -> Option<PathBuf> {
    let raw = default_path?.trim();
    if raw.is_empty() || raw.contains('\0') {
        return None;
    }
    let candidate = PathBuf::from(raw);
    if candidate.is_dir() {
        Some(candidate)
    } else if candidate.is_file() {
        candidate.parent().map(Path::to_path_buf)
    } else {
        None
    }
}

fn sanitize_notification_text(raw: &str) -> String {
    raw.chars()
        .filter(|c| *c != '\0')
        .take(MAX_NOTIFICATION_FIELD_LEN)
        .collect()
}

#[cfg(any(target_os = "linux", test))]
pub fn encode_file_uri(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let mut out = String::from("file://");
    for byte in raw.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric() || matches!(ch, '/' | '-' | '_' | '.' | '~') {
            out.push(ch);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(any(target_os = "macos", test))]
fn trim_trailing_slash(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.len() > 1 {
        trimmed.trim_end_matches('/').to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub fn pick_folder(default_path: Option<String>) -> Result<Option<String>, String> {
    let start_dir = resolve_start_dir(default_path.as_deref());

    #[cfg(target_os = "macos")]
    {
        const SCRIPT: &str = r#"on run argv
if (count of argv) > 0 then
    set targetDir to POSIX file (item 1 of argv)
    POSIX path of (choose folder with prompt "Select Folder" default location targetDir)
else
    POSIX path of (choose folder with prompt "Select Folder")
end if
end run"#;
        let mut cmd = Command::new("osascript");
        cmd.arg("-e").arg(SCRIPT).arg("--");
        if let Some(dir) = start_dir {
            cmd.arg(dir);
        }
        let output = cmd
            .output()
            .map_err(|e| format!("failed to launch folder picker: {e}"))?;
        if !output.status.success() {
            return Ok(None);
        }
        let selected = String::from_utf8_lossy(&output.stdout);
        let cleaned = trim_trailing_slash(&selected);
        return Ok(if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        });
    }

    #[cfg(target_os = "linux")]
    {
        let mut zenity = Command::new("zenity");
        zenity
            .arg("--file-selection")
            .arg("--directory")
            .arg("--title=Select Folder");
        if let Some(ref dir) = start_dir {
            let mut arg = String::from("--filename=");
            arg.push_str(&dir.to_string_lossy());
            if !arg.ends_with('/') {
                arg.push('/');
            }
            zenity.arg(arg);
        }
        match zenity.output() {
            Ok(output) => {
                if !output.status.success() {
                    return Ok(None);
                }
                let selected = String::from_utf8_lossy(&output.stdout).trim().to_owned();
                return Ok(if selected.is_empty() {
                    None
                } else {
                    Some(selected)
                });
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("failed to launch zenity folder picker: {err}")),
        }

        let mut kdialog = Command::new("kdialog");
        kdialog.arg("--getexistingdirectory");
        if let Some(ref dir) = start_dir {
            kdialog.arg(dir);
        } else {
            kdialog.arg(".");
        }
        kdialog.arg("--title").arg("Select Folder");
        match kdialog.output() {
            Ok(output) => {
                if !output.status.success() {
                    return Ok(None);
                }
                let selected = String::from_utf8_lossy(&output.stdout).trim().to_owned();
                Ok(if selected.is_empty() {
                    None
                } else {
                    Some(selected)
                })
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                Err("no native folder picker found (install zenity or kdialog)".to_owned())
            }
            Err(err) => Err(format!("failed to launch kdialog folder picker: {err}")),
        }
    }

    #[cfg(target_os = "windows")]
    {
        const PS_SCRIPT: &str = r#"Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = 'Select Folder'
$dlg.ShowNewFolderButton = $true
if ($env:HARPIA_PICK_DEFAULT_PATH) { $dlg.SelectedPath = $env:HARPIA_PICK_DEFAULT_PATH }
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.Write($dlg.SelectedPath)
}"#;
        let mut cmd = Command::new("powershell.exe");
        apply_no_window(&mut cmd);
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-STA",
            "-Command",
            PS_SCRIPT,
        ]);
        if let Some(dir) = start_dir {
            cmd.env("HARPIA_PICK_DEFAULT_PATH", dir);
        } else {
            cmd.env_remove("HARPIA_PICK_DEFAULT_PATH");
        }
        let output = cmd
            .output()
            .map_err(|e| format!("failed to launch Windows folder picker: {e}"))?;
        if !output.status.success() {
            return Ok(None);
        }
        let selected = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        Ok(if selected.is_empty() {
            None
        } else {
            Some(selected)
        })
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = start_dir;
        Err("native folder picker is not supported on this platform".to_owned())
    }
}

pub fn pick_file(
    default_path: Option<String>,
    multiple: Option<bool>,
    extensions: Option<Vec<String>>,
) -> Result<Option<Vec<String>>, String> {
    let start_dir = resolve_start_dir(default_path.as_deref());
    let allow_multiple = multiple.unwrap_or(false);
    let exts = sanitize_extensions(extensions);

    #[cfg(target_os = "macos")]
    {
        const SCRIPT: &str = r#"on run argv
set allowMulti to (item 1 of argv) is "1"
set defaultDir to item 2 of argv
set extList to {}
if (count of argv) > 2 then
    set extList to items 3 thru (count of argv) of argv
end if
if defaultDir is not "" and (count of extList) > 0 then
    set chosen to choose file with prompt "Select File" of type extList default location (POSIX file defaultDir) multiple selections allowed allowMulti
else if defaultDir is not "" then
    set chosen to choose file with prompt "Select File" default location (POSIX file defaultDir) multiple selections allowed allowMulti
else if (count of extList) > 0 then
    set chosen to choose file with prompt "Select File" of type extList multiple selections allowed allowMulti
else
    set chosen to choose file with prompt "Select File" multiple selections allowed allowMulti
end if
if allowMulti then
    set outPaths to {}
    repeat with f in chosen
        set end of outPaths to POSIX path of f
    end repeat
    set AppleScript's text item delimiters to linefeed
    return outPaths as text
else
    return POSIX path of chosen
end if
end run"#;
        let mut cmd = Command::new("osascript");
        cmd.arg("-e")
            .arg(SCRIPT)
            .arg("--")
            .arg(if allow_multiple { "1" } else { "0" })
            .arg(
                start_dir
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default(),
            );
        for ext in &exts {
            cmd.arg(ext);
        }
        let output = cmd
            .output()
            .map_err(|e| format!("failed to launch file picker: {e}"))?;
        if !output.status.success() {
            return Ok(None);
        }
        let paths: Vec<String> = String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        return Ok(if paths.is_empty() { None } else { Some(paths) });
    }

    #[cfg(target_os = "linux")]
    {
        let mut zenity = Command::new("zenity");
        zenity.arg("--file-selection").arg("--title=Select File");
        if allow_multiple {
            zenity.arg("--multiple").arg("--separator=\n");
        }
        if let Some(ref dir) = start_dir {
            let mut arg = String::from("--filename=");
            arg.push_str(&dir.to_string_lossy());
            if !arg.ends_with('/') {
                arg.push('/');
            }
            zenity.arg(arg);
        }
        if !exts.is_empty() {
            let patterns: Vec<String> = exts.iter().map(|e| format!("*.{e}")).collect();
            zenity.arg(format!(
                "--file-filter=Allowed files | {}",
                patterns.join(" ")
            ));
            zenity.arg("--file-filter=All files | *");
        }
        match zenity.output() {
            Ok(output) => {
                if !output.status.success() {
                    return Ok(None);
                }
                let paths: Vec<String> = String::from_utf8_lossy(&output.stdout)
                    .lines()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .collect();
                return Ok(if paths.is_empty() { None } else { Some(paths) });
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("failed to launch zenity file picker: {err}")),
        }

        let mut kdialog = Command::new("kdialog");
        kdialog.arg("--getopenfilename");
        if let Some(ref dir) = start_dir {
            kdialog.arg(dir);
        } else {
            kdialog.arg(".");
        }
        if !exts.is_empty() {
            let patterns: Vec<String> = exts.iter().map(|e| format!("*.{e}")).collect();
            kdialog.arg(patterns.join(" "));
        }
        if allow_multiple {
            kdialog.arg("--multiple").arg("--separate-output");
        }
        match kdialog.output() {
            Ok(output) => {
                if !output.status.success() {
                    return Ok(None);
                }
                let paths: Vec<String> = String::from_utf8_lossy(&output.stdout)
                    .lines()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .collect();
                Ok(if paths.is_empty() { None } else { Some(paths) })
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                Err("no native file picker found (install zenity or kdialog)".to_owned())
            }
            Err(err) => Err(format!("failed to launch kdialog file picker: {err}")),
        }
    }

    #[cfg(target_os = "windows")]
    {
        const PS_SCRIPT: &str = r#"Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Multiselect = ($env:HARPIA_PICK_MULTI -eq '1')
if ($env:HARPIA_PICK_DEFAULT_PATH) { $dlg.InitialDirectory = $env:HARPIA_PICK_DEFAULT_PATH }
if ($env:HARPIA_PICK_FILTER) { $dlg.Filter = $env:HARPIA_PICK_FILTER }
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    if ($dlg.Multiselect) {
        [Console]::Out.Write(($dlg.FileNames -join "`n"))
    } else {
        [Console]::Out.Write($dlg.FileName)
    }
}"#;
        let mut cmd = Command::new("powershell.exe");
        apply_no_window(&mut cmd);
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-STA",
            "-Command",
            PS_SCRIPT,
        ])
        .env("HARPIA_PICK_MULTI", if allow_multiple { "1" } else { "0" });
        if let Some(dir) = start_dir {
            cmd.env("HARPIA_PICK_DEFAULT_PATH", dir);
        } else {
            cmd.env_remove("HARPIA_PICK_DEFAULT_PATH");
        }
        if !exts.is_empty() {
            let patterns: Vec<String> = exts.iter().map(|e| format!("*.{e}")).collect();
            let filter = format!(
                "Allowed files ({0})|{0}|All files (*.*)|*.*",
                patterns.join(";")
            );
            cmd.env("HARPIA_PICK_FILTER", filter);
        } else {
            cmd.env_remove("HARPIA_PICK_FILTER");
        }
        let output = cmd
            .output()
            .map_err(|e| format!("failed to launch Windows file picker: {e}"))?;
        if !output.status.success() {
            return Ok(None);
        }
        let paths: Vec<String> = String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        Ok(if paths.is_empty() { None } else { Some(paths) })
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = (start_dir, allow_multiple, exts);
        Err("native file picker is not supported on this platform".to_owned())
    }
}

pub fn open_in_file_manager(path: String) -> Result<serde_json::Value, String> {
    let resolved = resolve_existing_path(&path)?;

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg("-R")
            .arg(&resolved)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to reveal in Finder: {e}"))?;
    }

    #[cfg(target_os = "windows")]
    {
        let mut arg = std::ffi::OsString::from("/select,");
        arg.push(&resolved);
        Command::new("explorer.exe")
            .arg(arg)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to reveal in Explorer: {e}"))?;
    }

    #[cfg(target_os = "linux")]
    {
        let file_uri = encode_file_uri(&resolved);
        let dbus_ok = Command::new("dbus-send")
            .args([
                "--session",
                "--dest=org.freedesktop.FileManager1",
                "--type=method_call",
                "/org/freedesktop/FileManager1",
                "org.freedesktop.FileManager1.ShowItems",
            ])
            .arg(format!("array:string:{file_uri}"))
            .arg("string:")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());

        if !dbus_ok {
            let target_dir = if resolved.is_dir() {
                resolved.as_path()
            } else {
                resolved.parent().unwrap_or(resolved.as_path())
            };
            Command::new("xdg-open")
                .arg(target_dir)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("failed to open file manager: {e}"))?;
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        return Err("reveal in file manager is not supported on this platform".to_owned());
    }

    Ok(serde_json::json!({
        "ok": true,
        "path": resolved.to_string_lossy(),
    }))
}

pub fn open_in_external_editor(
    path: String,
    editor: Option<String>,
) -> Result<serde_json::Value, String> {
    let resolved = resolve_existing_path(&path)?;
    let chosen = resolve_allowed_editor(editor.as_deref())?;

    let spawn_result = Command::new(chosen)
        .arg(&resolved)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();

    #[cfg(target_os = "windows")]
    let spawn_result = match spawn_result {
        Ok(child) => Ok(child),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut fallback = Command::new(format!("{chosen}.cmd"));
            apply_no_window(&mut fallback);
            fallback
                .arg(&resolved)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
        }
        Err(err) => Err(err),
    };

    spawn_result.map_err(|e| format!("failed to launch external editor '{chosen}': {e}"))?;

    Ok(serde_json::json!({
        "ok": true,
        "editor": chosen,
        "path": resolved.to_string_lossy(),
    }))
}

pub fn open_path(path: String) -> Result<serde_json::Value, String> {
    let resolved = resolve_existing_path(&path)?;

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&resolved)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open path: {e}"))?;
    }

    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(&resolved)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open path: {e}"))?;
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("explorer.exe")
            .arg(&resolved)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open path: {e}"))?;
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        return Err("open path is not supported on this platform".to_owned());
    }

    Ok(serde_json::json!({
        "ok": true,
        "path": resolved.to_string_lossy(),
    }))
}

pub fn open_url(url: String) -> Result<serde_json::Value, String> {
    let validated = validate_external_url(&url)?;

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&validated)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open URL: {e}"))?;
    }

    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(&validated)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open URL: {e}"))?;
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", &validated])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to open URL: {e}"))?;
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        return Err("open URL is not supported on this platform".to_owned());
    }

    Ok(serde_json::json!({
        "ok": true,
        "url": validated,
    }))
}

pub fn send_notification(title: String, body: String) -> Result<serde_json::Value, String> {
    let clean_title = sanitize_notification_text(&title);
    let clean_body = sanitize_notification_text(&body);

    #[cfg(target_os = "macos")]
    {
        const SCRIPT: &str = r#"on run argv
display notification (item 2 of argv) with title (item 1 of argv)
end run"#;
        match Command::new("osascript")
            .arg("-e")
            .arg(SCRIPT)
            .arg("--")
            .arg(&clean_title)
            .arg(&clean_body)
            .status()
        {
            Ok(s) if s.success() => {
                return Ok(serde_json::json!({ "ok": true, "delivered": true }));
            }
            Ok(s) => {
                return Ok(serde_json::json!({
                    "ok": false,
                    "delivered": false,
                    "reason": format!("osascript exited with status {s}")
                }));
            }
            Err(err) => {
                return Ok(serde_json::json!({
                    "ok": false,
                    "delivered": false,
                    "reason": err.to_string()
                }));
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        match Command::new("notify-send")
            .arg("--app-name=Harpia")
            .arg("--")
            .arg(&clean_title)
            .arg(&clean_body)
            .status()
        {
            Ok(s) if s.success() => Ok(serde_json::json!({ "ok": true, "delivered": true })),
            Ok(s) => Ok(serde_json::json!({
                "ok": false,
                "delivered": false,
                "reason": format!("notify-send exited with status {s}")
            })),
            Err(err) => Ok(serde_json::json!({
                "ok": false,
                "delivered": false,
                "reason": err.to_string()
            })),
        }
    }

    #[cfg(target_os = "windows")]
    {
        const PS_SCRIPT: &str = r#"Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Information
$n.BalloonTipTitle = $env:HARPIA_NOTIFY_TITLE
$n.BalloonTipText = $env:HARPIA_NOTIFY_BODY
$n.Visible = $true
$n.ShowBalloonTip(4000)
Start-Sleep -Milliseconds 300
$n.Dispose()"#;
        let mut cmd = Command::new("powershell.exe");
        apply_no_window(&mut cmd);
        match cmd
            .args(["-NoProfile", "-NonInteractive", "-Command", PS_SCRIPT])
            .env("HARPIA_NOTIFY_TITLE", &clean_title)
            .env("HARPIA_NOTIFY_BODY", &clean_body)
            .status()
        {
            Ok(s) if s.success() => Ok(serde_json::json!({ "ok": true, "delivered": true })),
            Ok(s) => Ok(serde_json::json!({
                "ok": false,
                "delivered": false,
                "reason": format!("powershell exited with status {s}")
            })),
            Err(err) => Ok(serde_json::json!({
                "ok": false,
                "delivered": false,
                "reason": err.to_string()
            })),
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = (clean_title, clean_body);
        Ok(serde_json::json!({
            "ok": false,
            "delivered": false,
            "reason": "desktop notifications not supported on this platform"
        }))
    }
}

pub fn clipboard_read_image() -> Result<Option<serde_json::Value>, String> {
    let bytes = read_clipboard_png_bytes()?;
    let Some(png) = bytes else {
        return Ok(None);
    };
    if !is_valid_png(&png) {
        return Ok(None);
    }
    Ok(Some(serde_json::json!({
        "base64": BASE64_STANDARD.encode(&png),
        "mimeType": "image/png",
    })))
}

fn read_clipboard_png_bytes() -> Result<Option<Vec<u8>>, String> {
    #[cfg(target_os = "linux")]
    {
        let try_wl = || {
            Command::new("wl-paste")
                .args(["--no-newline", "-t", "image/png"])
                .output()
        };
        let try_xclip = || {
            Command::new("xclip")
                .args(["-selection", "clipboard", "-t", "image/png", "-o"])
                .output()
        };

        let prefer_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
        let attempts: [fn() -> std::io::Result<std::process::Output>; 2] = if prefer_wayland {
            [try_wl, try_xclip]
        } else {
            [try_xclip, try_wl]
        };

        for attempt in attempts {
            if let Ok(output) = attempt()
                && output.status.success()
                && !output.stdout.is_empty()
            {
                return Ok(Some(output.stdout));
            }
        }
        Ok(None)
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = Command::new("pngpaste").arg("-").output()
            && output.status.success()
            && !output.stdout.is_empty()
        {
            return Ok(Some(output.stdout));
        }

        let tmp = std::env::temp_dir().join(format!("harpia-clip-{}.png", uuid::Uuid::new_v4()));
        const SCRIPT: &str = r#"on run argv
set outPath to POSIX file (item 1 of argv)
set imgData to the clipboard as «class PNGf»
set f to open for access outPath with write permission
set eof of f to 0
write imgData to f
close access f
end run"#;
        let status = Command::new("osascript")
            .arg("-e")
            .arg(SCRIPT)
            .arg("--")
            .arg(&tmp)
            .status();
        let bytes = if status.is_ok_and(|s| s.success()) {
            std::fs::read(&tmp).ok()
        } else {
            None
        };
        let _ = std::fs::remove_file(&tmp);
        Ok(bytes.filter(|b| !b.is_empty()))
    }

    #[cfg(target_os = "windows")]
    {
        const PS_SCRIPT: &str = r#"Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$img = [System.Windows.Forms.Clipboard]::GetImage()
if ($null -ne $img) {
    $ms = New-Object System.IO.MemoryStream
    $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    [Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))
    $ms.Dispose()
    $img.Dispose()
}"#;
        let mut cmd = Command::new("powershell.exe");
        apply_no_window(&mut cmd);
        let Ok(output) = cmd
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-Command",
                PS_SCRIPT,
            ])
            .output()
        else {
            return Ok(None);
        };
        if !output.status.success() {
            return Ok(None);
        }
        let encoded = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if encoded.is_empty() {
            return Ok(None);
        }
        let decoded = BASE64_STANDARD
            .decode(encoded.as_bytes())
            .map_err(|e| format!("invalid clipboard base64 output: {e}"))?;
        Ok(Some(decoded))
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        Ok(None)
    }
}

fn cli_binary_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "harpia.exe"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "harpia"
    }
}

fn is_usable_cli_binary(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 {
        return false;
    }
    if meta.len() <= 512
        && let Ok(bytes) = std::fs::read(path)
        && bytes
            .windows(DEV_SIDECAR_PLACEHOLDER_MARKER.len())
            .any(|w| w == DEV_SIDECAR_PLACEHOLDER_MARKER)
    {
        return false;
    }
    true
}

pub fn find_bundled_cli(resource_dir: Option<&Path>) -> Option<PathBuf> {
    let primary = cli_binary_name();
    let preview_name = if cfg!(target_os = "windows") {
        "harpia-preview-cli.exe"
    } else {
        "harpia-preview-cli"
    };
    let exe_is_preview = std::env::current_exe()
        .ok()
        .and_then(|p| {
            p.file_stem()
                .map(|s| s.to_string_lossy().to_ascii_lowercase())
        })
        .is_some_and(|stem| stem.contains("preview"));
    let names = if exe_is_preview {
        [preview_name, primary]
    } else {
        [primary, preview_name]
    };

    let mut candidates = Vec::new();
    for bin_name in names {
        if let Ok(exe) = std::env::current_exe()
            && let Some(exe_dir) = exe.parent()
        {
            candidates.push(exe_dir.join(bin_name));
            candidates.push(exe_dir.join("binaries").join(bin_name));
        }

        if let Some(res_dir) = resource_dir {
            candidates.push(res_dir.join(bin_name));
            candidates.push(res_dir.join("binaries").join(bin_name));
        }
    }

    for candidate in candidates {
        if is_usable_cli_binary(&candidate) {
            return Some(std::fs::canonicalize(&candidate).unwrap_or(candidate));
        }
    }
    None
}

fn resolve_home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("USERPROFILE").map(PathBuf::from)
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

fn default_cli_install_candidates() -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let mut out = vec![PathBuf::from("/usr/local/bin/harpia")];
        if let Some(home) = resolve_home_dir() {
            out.push(home.join(".local").join("bin").join("harpia"));
        }
        out
    }

    #[cfg(target_os = "linux")]
    {
        let mut out = Vec::new();
        if let Some(home) = resolve_home_dir() {
            out.push(home.join(".local").join("bin").join("harpia"));
        }
        out
    }

    #[cfg(target_os = "windows")]
    {
        let mut out = Vec::new();
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            out.push(
                PathBuf::from(local_app_data)
                    .join("Harpia")
                    .join("bin")
                    .join("harpia.exe"),
            );
        } else if let Some(home) = resolve_home_dir() {
            out.push(
                home.join("AppData")
                    .join("Local")
                    .join("Harpia")
                    .join("bin")
                    .join("harpia.exe"),
            );
        }
        out
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        Vec::new()
    }
}

fn normalize_dir_for_compare(dir: &Path) -> PathBuf {
    std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf())
}

fn is_dir_in_path_env(dir: &Path, path_env: Option<&std::ffi::OsStr>) -> bool {
    let Some(raw) = path_env else {
        return false;
    };
    let target = normalize_dir_for_compare(dir);
    for entry in std::env::split_paths(raw) {
        if entry.as_os_str().is_empty() {
            continue;
        }
        let normalized = normalize_dir_for_compare(&entry);
        #[cfg(target_os = "windows")]
        {
            if normalized
                .to_string_lossy()
                .eq_ignore_ascii_case(&target.to_string_lossy())
            {
                return true;
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            if normalized == target {
                return true;
            }
        }
    }
    false
}

fn files_equal(a: &Path, b: &Path) -> bool {
    let (Ok(meta_a), Ok(meta_b)) = (std::fs::metadata(a), std::fs::metadata(b)) else {
        return false;
    };
    if meta_a.len() != meta_b.len() {
        return false;
    }
    let (Ok(mut file_a), Ok(mut file_b)) = (File::open(a), File::open(b)) else {
        return false;
    };
    let mut buf_a = [0u8; 16 * 1024];
    let mut buf_b = [0u8; 16 * 1024];
    loop {
        let Ok(n_a) = file_a.read(&mut buf_a) else {
            return false;
        };
        let Ok(n_b) = file_b.read(&mut buf_b) else {
            return false;
        };
        if n_a != n_b || buf_a[..n_a] != buf_b[..n_b] {
            return false;
        }
        if n_a == 0 {
            return true;
        }
    }
}

fn probe_cli_version_raw(bin: &Path) -> Option<String> {
    let mut cmd = Command::new(bin);
    apply_no_window(&mut cmd);
    let output = cmd
        .arg("--version")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().next()?.trim();
    if line.is_empty() {
        None
    } else {
        Some(line.to_owned())
    }
}

fn parse_cli_version_line(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed
        .strip_prefix("harpia ")
        .or_else(|| trimmed.strip_prefix("Harpia "))
    {
        let ver = rest.split_whitespace().next().unwrap_or("").trim();
        if !ver.is_empty() {
            return Some(ver.to_owned());
        }
    }
    Some(trimmed.to_owned())
}

fn is_harpia_managed_cli(install_path: &Path, bundled_path: Option<&Path>) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(install_path) else {
        return false;
    };
    if meta.is_dir() {
        return false;
    }

    if meta.file_type().is_symlink() {
        let Ok(target) = std::fs::read_link(install_path) else {
            return false;
        };
        if let Some(bundled) = bundled_path {
            let resolved_target = if target.is_absolute() {
                target.clone()
            } else if let Some(parent) = install_path.parent() {
                parent.join(&target)
            } else {
                target.clone()
            };
            let canon_target = std::fs::canonicalize(&resolved_target).unwrap_or(resolved_target);
            let canon_bundled =
                std::fs::canonicalize(bundled).unwrap_or_else(|_| bundled.to_path_buf());
            if canon_target == canon_bundled {
                return true;
            }
        }
        let target_lower = target.to_string_lossy().to_ascii_lowercase();
        let file_name_matches = target
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.to_ascii_lowercase().starts_with("harpia"));
        return file_name_matches || target_lower.contains("harpia");
    }

    if meta.is_file() {
        if let Some(bundled) = bundled_path
            && files_equal(install_path, bundled)
        {
            return true;
        }
        #[cfg(target_os = "windows")]
        {
            let in_harpia_bin = install_path
                .parent()
                .and_then(|p| p.file_name())
                .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("bin"))
                && install_path
                    .parent()
                    .and_then(Path::parent)
                    .and_then(|p| p.file_name())
                    .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("Harpia"));
            if in_harpia_bin {
                return true;
            }
        }
        if let Some(raw_ver) = probe_cli_version_raw(install_path)
            && raw_ver.to_ascii_lowercase().starts_with("harpia ")
        {
            return true;
        }
    }

    false
}

fn cli_status_with_paths(
    bundled_path: Option<&Path>,
    candidates: &[PathBuf],
    path_env: Option<&std::ffi::OsStr>,
) -> CliStatus {
    let bundled_str = bundled_path.map(|p| p.to_string_lossy().into_owned());
    let existing = candidates
        .iter()
        .find(|p| std::fs::symlink_metadata(p).is_ok());

    let Some(installed) = existing else {
        let on_path = candidates
            .iter()
            .filter_map(|p| p.parent())
            .any(|dir| is_dir_in_path_env(dir, path_env));
        return CliStatus {
            state: "not_installed",
            installed_path: None,
            bundled_path: bundled_str,
            on_path,
            version: None,
        };
    };

    let on_path = installed
        .parent()
        .is_some_and(|dir| is_dir_in_path_env(dir, path_env));

    let Ok(meta) = std::fs::symlink_metadata(installed) else {
        return CliStatus {
            state: "not_installed",
            installed_path: None,
            bundled_path: bundled_str,
            on_path,
            version: None,
        };
    };

    let state = if meta.file_type().is_symlink() {
        if !installed.exists() {
            "outdated"
        } else if let Some(bundled) = bundled_path {
            let canon_installed =
                std::fs::canonicalize(installed).unwrap_or_else(|_| installed.to_path_buf());
            let canon_bundled =
                std::fs::canonicalize(bundled).unwrap_or_else(|_| bundled.to_path_buf());
            if canon_installed == canon_bundled {
                "installed"
            } else {
                "outdated"
            }
        } else {
            "installed"
        }
    } else if meta.is_file() {
        if let Some(bundled) = bundled_path {
            if files_equal(installed, bundled) {
                "installed"
            } else {
                "outdated"
            }
        } else {
            "installed"
        }
    } else {
        "outdated"
    };

    let version = if installed.is_file() {
        probe_cli_version_raw(installed)
            .as_deref()
            .and_then(parse_cli_version_line)
    } else {
        None
    };

    CliStatus {
        state,
        installed_path: Some(installed.to_string_lossy().into_owned()),
        bundled_path: bundled_str,
        on_path,
        version,
    }
}

fn cli_install_with_paths(
    bundled_path: Option<&Path>,
    candidates: &[PathBuf],
    path_env: Option<&std::ffi::OsStr>,
) -> Result<CliStatus, String> {
    let bundled = bundled_path.ok_or_else(|| {
        "bundled harpia CLI binary was not found next to the application".to_owned()
    })?;
    if !is_usable_cli_binary(bundled) {
        return Err(format!(
            "bundled harpia CLI binary is unavailable at {}",
            bundled.display()
        ));
    }
    if candidates.is_empty() {
        return Err(
            "no supported CLI install directory could be resolved for this platform".to_owned(),
        );
    }

    let mut last_perm_err: Option<String> = None;

    for target in candidates {
        if let Ok(meta) = std::fs::symlink_metadata(target) {
            if meta.is_dir() {
                return Err(format!(
                    "refusing to overwrite directory at {}",
                    target.display()
                ));
            }
            if !is_harpia_managed_cli(target, Some(bundled)) {
                return Err(format!(
                    "refusing to overwrite existing non-Harpia file at {}",
                    target.display()
                ));
            }
        }

        let Some(parent) = target.parent() else {
            continue;
        };
        if let Err(err) = std::fs::create_dir_all(parent) {
            if err.kind() == std::io::ErrorKind::PermissionDenied {
                last_perm_err = Some(format!(
                    "permission denied creating {}: {err}",
                    parent.display()
                ));
                continue;
            }
            return Err(format!(
                "failed to create CLI install directory {}: {err}",
                parent.display()
            ));
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};
            let _ = std::fs::set_permissions(bundled, std::fs::Permissions::from_mode(0o755));
            let tmp = parent.join(format!(".harpia-cli-tmp-{}", uuid::Uuid::new_v4()));
            if let Err(err) = symlink(bundled, &tmp) {
                if err.kind() == std::io::ErrorKind::PermissionDenied {
                    last_perm_err = Some(format!(
                        "permission denied writing to {}: {err}",
                        parent.display()
                    ));
                    continue;
                }
                return Err(format!(
                    "failed to create symlink in {}: {err}",
                    parent.display()
                ));
            }
            if let Err(err) = std::fs::rename(&tmp, target) {
                let _ = std::fs::remove_file(&tmp);
                if err.kind() == std::io::ErrorKind::PermissionDenied {
                    last_perm_err = Some(format!(
                        "permission denied installing {}: {err}",
                        target.display()
                    ));
                    continue;
                }
                return Err(format!(
                    "failed to install CLI symlink at {}: {err}",
                    target.display()
                ));
            }
            return Ok(cli_status_with_paths(Some(bundled), candidates, path_env));
        }

        #[cfg(windows)]
        {
            let tmp = parent.join(format!(".harpia-cli-tmp-{}.exe", uuid::Uuid::new_v4()));
            if let Err(err) = std::fs::copy(bundled, &tmp) {
                if err.kind() == std::io::ErrorKind::PermissionDenied {
                    last_perm_err = Some(format!(
                        "permission denied writing to {}: {err}",
                        parent.display()
                    ));
                    continue;
                }
                return Err(format!(
                    "failed to copy CLI binary to {}: {err}",
                    parent.display()
                ));
            }
            if target.exists() {
                let _ = std::fs::remove_file(target);
            }
            if let Err(err) = std::fs::rename(&tmp, target) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!(
                    "failed to install CLI binary at {}: {err}",
                    target.display()
                ));
            }
            return Ok(cli_status_with_paths(Some(bundled), candidates, path_env));
        }
    }

    Err(last_perm_err.unwrap_or_else(|| {
        "failed to install harpia CLI into any candidate bin directory".to_owned()
    }))
}

fn cli_remove_with_paths(
    bundled_path: Option<&Path>,
    candidates: &[PathBuf],
    path_env: Option<&std::ffi::OsStr>,
) -> Result<CliStatus, String> {
    for target in candidates {
        if std::fs::symlink_metadata(target).is_err() {
            continue;
        }
        if !is_harpia_managed_cli(target, bundled_path) {
            return Err(format!(
                "refusing to remove non-Harpia file at {}",
                target.display()
            ));
        }
        std::fs::remove_file(target)
            .map_err(|err| format!("failed to remove CLI at {}: {err}", target.display()))?;
    }
    Ok(cli_status_with_paths(bundled_path, candidates, path_env))
}

pub fn cli_status(resource_dir: Option<&Path>) -> Result<CliStatus, String> {
    let bundled = find_bundled_cli(resource_dir);
    let candidates = default_cli_install_candidates();
    let path_env = std::env::var_os("PATH");
    Ok(cli_status_with_paths(
        bundled.as_deref(),
        &candidates,
        path_env.as_deref(),
    ))
}

pub fn cli_install(resource_dir: Option<&Path>) -> Result<CliStatus, String> {
    let bundled = find_bundled_cli(resource_dir);
    let candidates = default_cli_install_candidates();
    let path_env = std::env::var_os("PATH");
    cli_install_with_paths(bundled.as_deref(), &candidates, path_env.as_deref())
}

pub fn cli_remove(resource_dir: Option<&Path>) -> Result<CliStatus, String> {
    let bundled = find_bundled_cli(resource_dir);
    let candidates = default_cli_install_candidates();
    let path_env = std::env::var_os("PATH");
    cli_remove_with_paths(bundled.as_deref(), &candidates, path_env.as_deref())
}

pub fn normalize_and_sort_fonts<I: IntoIterator<Item = String>>(families: I) -> Vec<String> {
    let mut deduped: BTreeMap<String, String> = BTreeMap::new();
    for raw in families {
        let cleaned = raw
            .replace("\\,", ",")
            .replace("\\:", ":")
            .trim()
            .trim_matches('"')
            .trim()
            .to_owned();
        if cleaned.is_empty() || cleaned.starts_with('.') {
            continue;
        }
        let key = cleaned.to_ascii_lowercase();
        deduped.entry(key).or_insert(cleaned);
    }
    deduped.into_values().collect()
}

#[cfg(any(target_os = "linux", test))]
pub fn parse_fc_list_output(stdout: &str) -> Vec<String> {
    let mut families = Vec::new();
    for line in stdout.lines() {
        for part in line.split(',') {
            let trimmed = part.trim();
            if !trimmed.is_empty() {
                families.push(trimmed.to_owned());
            }
        }
    }
    normalize_and_sort_fonts(families)
}

fn read_u16_be(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice = bytes.get(offset..offset + 2)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_u32_be(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset + 4)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn parse_sfnt_name_table(file: &mut File, sfnt_offset: u64) -> Option<String> {
    file.seek(SeekFrom::Start(sfnt_offset)).ok()?;
    let mut hdr = [0u8; 12];
    file.read_exact(&mut hdr).ok()?;
    let num_tables = read_u16_be(&hdr, 4)? as usize;
    if num_tables == 0 || num_tables > 256 {
        return None;
    }

    let mut dir_buf = vec![0u8; num_tables * 16];
    file.read_exact(&mut dir_buf).ok()?;

    let mut name_table: Option<(u64, usize)> = None;
    for i in 0..num_tables {
        let rec = &dir_buf[i * 16..(i + 1) * 16];
        if &rec[0..4] == b"name" {
            let offset = read_u32_be(rec, 8)? as u64;
            let length = read_u32_be(rec, 12)? as usize;
            if (6..=512 * 1024).contains(&length) {
                name_table = Some((offset, length));
            }
            break;
        }
    }
    let (name_offset, name_len) = name_table?;

    file.seek(SeekFrom::Start(name_offset)).ok()?;
    let mut table = vec![0u8; name_len];
    file.read_exact(&mut table).ok()?;

    let count = read_u16_be(&table, 2)? as usize;
    let string_storage = read_u16_be(&table, 4)? as usize;

    let mut best: Option<(u8, String)> = None;
    for i in 0..count {
        let rec_off = 6 + i * 12;
        if rec_off + 12 > table.len() {
            break;
        }
        let platform_id = read_u16_be(&table, rec_off)?;
        let encoding_id = read_u16_be(&table, rec_off + 2)?;
        let language_id = read_u16_be(&table, rec_off + 4)?;
        let name_id = read_u16_be(&table, rec_off + 6)?;
        let len = read_u16_be(&table, rec_off + 8)? as usize;
        let off = read_u16_be(&table, rec_off + 10)? as usize;

        if name_id != 16 && name_id != 1 {
            continue;
        }
        let start = string_storage.checked_add(off)?;
        let end = start.checked_add(len)?;
        let raw = table.get(start..end)?;

        let decoded = if platform_id == 3 || platform_id == 0 {
            if raw.len() % 2 != 0 {
                continue;
            }
            let units: Vec<u16> = raw
                .as_chunks::<2>()
                .0
                .iter()
                .map(|c| u16::from_be_bytes(*c))
                .collect();
            String::from_utf16(&units).ok()?
        } else if platform_id == 1 && encoding_id == 0 {
            raw.iter()
                .filter(|b| b.is_ascii() && !b.is_ascii_control())
                .map(|b| *b as char)
                .collect()
        } else {
            continue;
        };

        let trimmed = decoded.trim().to_owned();
        if trimmed.is_empty() {
            continue;
        }

        let is_english = (platform_id == 3 && language_id == 0x0409)
            || (platform_id == 1 && language_id == 0)
            || platform_id == 0;
        let score = match (name_id == 16, is_english) {
            (true, true) => 4,
            (true, false) => 3,
            (false, true) => 2,
            (false, false) => 1,
        };
        if best
            .as_ref()
            .is_none_or(|(best_score, _)| score > *best_score)
        {
            best = Some((score, trimmed));
        }
    }

    best.map(|(_, s)| s)
}

fn extract_font_families_from_file(path: &Path) -> Vec<String> {
    let mut families = Vec::new();
    if let Ok(mut file) = File::open(path) {
        let mut magic = [0u8; 12];
        if file.read_exact(&mut magic).is_ok() {
            if &magic[0..4] == b"ttcf" {
                let num_fonts = read_u32_be(&magic, 8).unwrap_or(0).min(16) as usize;
                let mut offsets_buf = vec![0u8; num_fonts * 4];
                if file.read_exact(&mut offsets_buf).is_ok() {
                    for i in 0..num_fonts {
                        if let Some(off) = read_u32_be(&offsets_buf, i * 4)
                            && let Some(name) = parse_sfnt_name_table(&mut file, off as u64)
                        {
                            families.push(name);
                        }
                    }
                }
            } else if matches!(
                &magic[0..4],
                b"\x00\x01\x00\x00" | b"OTTO" | b"true" | b"typ1"
            ) && let Some(name) = parse_sfnt_name_table(&mut file, 0)
            {
                families.push(name);
            }
        }
    }

    if families.is_empty()
        && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
    {
        let fallback = clean_font_filename_stem(stem);
        if !fallback.is_empty() {
            families.push(fallback);
        }
    }
    families
}

fn clean_font_filename_stem(stem: &str) -> String {
    let base = stem.split('-').next().unwrap_or(stem).replace('_', " ");
    base.trim().to_owned()
}

fn scan_font_dir_recursive(dir: &Path, depth: usize, out: &mut Vec<String>) {
    if depth == 0 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            scan_font_dir_recursive(&path, depth - 1, out);
            continue;
        }
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if matches!(
            ext.to_ascii_lowercase().as_str(),
            "ttf" | "otf" | "ttc" | "otc" | "dfont"
        ) {
            out.extend(extract_font_families_from_file(&path));
        }
    }
}

fn scan_font_dirs(dirs: &[PathBuf]) -> Vec<String> {
    let mut raw = Vec::new();
    for dir in dirs {
        if dir.is_dir() {
            scan_font_dir_recursive(dir, 4, &mut raw);
        }
    }
    normalize_and_sort_fonts(raw)
}

pub fn list_system_fonts() -> Result<Vec<String>, String> {
    #[cfg(target_os = "linux")]
    {
        let mut cmd = Command::new("fc-list");
        apply_no_window(&mut cmd);
        if let Ok(output) = cmd
            .args([":", "family"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            && output.status.success()
        {
            let parsed = parse_fc_list_output(&String::from_utf8_lossy(&output.stdout));
            if !parsed.is_empty() {
                return Ok(parsed);
            }
        }
        let mut dirs = vec![
            PathBuf::from("/usr/share/fonts"),
            PathBuf::from("/usr/local/share/fonts"),
        ];
        if let Some(home) = resolve_home_dir() {
            dirs.push(home.join(".local").join("share").join("fonts"));
            dirs.push(home.join(".fonts"));
        }
        Ok(scan_font_dirs(&dirs))
    }

    #[cfg(target_os = "macos")]
    {
        let mut dirs = vec![
            PathBuf::from("/System/Library/Fonts"),
            PathBuf::from("/Library/Fonts"),
        ];
        if let Some(home) = resolve_home_dir() {
            dirs.push(home.join("Library").join("Fonts"));
        }
        Ok(scan_font_dirs(&dirs))
    }

    #[cfg(target_os = "windows")]
    {
        let mut dirs = Vec::new();
        if let Some(windir) = std::env::var_os("WINDIR") {
            dirs.push(PathBuf::from(windir).join("Fonts"));
        } else {
            dirs.push(PathBuf::from(r"C:\Windows\Fonts"));
        }
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            dirs.push(
                PathBuf::from(local_app_data)
                    .join("Microsoft")
                    .join("Windows")
                    .join("Fonts"),
            );
        }
        Ok(scan_font_dirs(&dirs))
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_external_url_allows_safe_schemes_and_rejects_dangerous_ones() {
        assert!(validate_external_url("https://getharpia.dev/docs?a=1&b=2").is_ok());
        assert!(validate_external_url("http://127.0.0.1:8080/preview").is_ok());
        assert!(validate_external_url("mailto:team@getharpia.dev").is_ok());

        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("data:text/html,<script>").is_err());
        assert!(validate_external_url("ssh://host").is_err());
        assert!(validate_external_url("https://example.com\nEvil").is_err());
        assert!(validate_external_url("https://example.com /evil").is_err());
        assert!(validate_external_url("   ").is_err());
    }

    #[test]
    fn resolve_allowed_editor_enforces_strict_allowlist() {
        assert_eq!(resolve_allowed_editor(Some("code")), Ok("code"));
        assert_eq!(resolve_allowed_editor(Some("  CURSOR ")), Ok("cursor"));
        assert_eq!(
            resolve_allowed_editor(Some("antigravity")),
            Ok("antigravity")
        );
        assert_eq!(resolve_allowed_editor(Some("webstorm")), Ok("webstorm"));

        assert!(resolve_allowed_editor(Some("sh")).is_err());
        assert!(resolve_allowed_editor(Some("code; rm -rf /")).is_err());
        assert!(resolve_allowed_editor(Some("/bin/bash")).is_err());
    }

    #[test]
    fn sanitize_extensions_strips_dots_and_shell_chars() {
        let out = sanitize_extensions(Some(vec![
            ".RS".to_owned(),
            "*.ts".to_owned(),
            "tsx".to_owned(),
            "rs".to_owned(),
            ";rm -rf".to_owned(),
            "   ".to_owned(),
        ]));
        assert_eq!(out, vec!["rs", "ts", "tsx", "rm-rf"]);
    }

    #[test]
    fn encode_file_uri_percent_encodes_spaces_and_special_chars() {
        let uri = encode_file_uri(Path::new("/tmp/my folder/file #1.txt"));
        assert_eq!(uri, "file:///tmp/my%20folder/file%20%231.txt");
    }

    #[test]
    fn png_magic_validation_rejects_non_png_payloads() {
        let mut valid = PNG_MAGIC.to_vec();
        valid.extend_from_slice(b"rest");
        assert!(is_valid_png(&valid));
        assert!(!is_valid_png(b"not a png"));
        assert!(!is_valid_png(b""));
    }

    #[test]
    fn trim_trailing_slash_preserves_root() {
        assert_eq!(trim_trailing_slash("/"), "/");
        assert_eq!(
            trim_trailing_slash("/Users/dev/project/\n"),
            "/Users/dev/project"
        );
    }

    #[test]
    fn app_info_reports_cargo_version_and_target_metadata() {
        let info = app_info();
        assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(info.platform, std::env::consts::OS);
        assert_eq!(info.arch, std::env::consts::ARCH);
    }

    #[test]
    fn cli_version_parser_extracts_semver_token() {
        assert_eq!(
            parse_cli_version_line("harpia 0.1.0"),
            Some("0.1.0".to_owned())
        );
        assert_eq!(
            parse_cli_version_line("harpia 0.2.3-preview.1 (abc123)\n"),
            Some("0.2.3-preview.1".to_owned())
        );
        assert_eq!(parse_cli_version_line("   "), None);
    }

    #[test]
    fn dev_sidecar_placeholder_is_not_treated_as_usable_cli()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = std::env::temp_dir().join(format!("harpia-placeholder-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir)?;
        let placeholder = dir.join("harpia");
        std::fs::write(
            &placeholder,
            b"#!/bin/sh\n# HARPIA_DEV_SIDECAR_PLACEHOLDER\nexit 1\n",
        )?;
        assert!(!is_usable_cli_binary(&placeholder));

        let real_bin = dir.join("harpia-real");
        std::fs::write(&real_bin, b"#!/bin/sh\necho 'harpia 0.1.0'\n")?;
        assert!(is_usable_cli_binary(&real_bin));

        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn cli_install_status_outdated_and_remove_lifecycle() -> Result<(), Box<dyn std::error::Error>>
    {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let root = std::env::temp_dir().join(format!("harpia-cli-test-{}", uuid::Uuid::new_v4()));
        let bundle_dir = root.join("bundle");
        let bin_dir = root.join("bin");
        std::fs::create_dir_all(&bundle_dir)?;

        let bundled = bundle_dir.join("harpia");
        std::fs::write(&bundled, b"#!/bin/sh\necho 'harpia 0.9.1'\n")?;
        std::fs::set_permissions(&bundled, std::fs::Permissions::from_mode(0o755))?;

        let target = bin_dir.join("harpia");
        let candidates = vec![target.clone()];
        let path_env = std::ffi::OsString::from(bin_dir.as_os_str());

        let initial = cli_status_with_paths(Some(&bundled), &candidates, Some(&path_env));
        assert_eq!(initial.state, "not_installed");
        assert!(initial.installed_path.is_none());
        assert!(initial.bundled_path.is_some());

        let installed = cli_install_with_paths(Some(&bundled), &candidates, Some(&path_env))?;
        assert_eq!(installed.state, "installed");
        assert_eq!(
            installed.installed_path.as_deref(),
            Some(target.to_string_lossy().as_ref())
        );
        assert!(installed.on_path);
        assert_eq!(installed.version.as_deref(), Some("0.9.1"));

        let off_path = cli_status_with_paths(
            Some(&bundled),
            &candidates,
            Some(std::ffi::OsStr::new("/nowhere")),
        );
        assert!(!off_path.on_path);

        // Pointing symlink to an older Harpia binary marks status as outdated.
        let older_bundled = bundle_dir.join("harpia-old");
        std::fs::write(&older_bundled, b"#!/bin/sh\necho 'harpia 0.8.0'\n")?;
        std::fs::set_permissions(&older_bundled, std::fs::Permissions::from_mode(0o755))?;
        std::fs::remove_file(&target)?;
        symlink(&older_bundled, &target)?;

        let outdated = cli_status_with_paths(Some(&bundled), &candidates, Some(&path_env));
        assert_eq!(outdated.state, "outdated");
        assert_eq!(outdated.version.as_deref(), Some("0.8.0"));

        // Re-install replaces outdated Harpia symlink cleanly.
        let updated = cli_install_with_paths(Some(&bundled), &candidates, Some(&path_env))?;
        assert_eq!(updated.state, "installed");
        assert_eq!(updated.version.as_deref(), Some("0.9.1"));

        // Remove cleans up Harpia-managed symlink.
        let removed = cli_remove_with_paths(Some(&bundled), &candidates, Some(&path_env))?;
        assert_eq!(removed.state, "not_installed");
        assert!(removed.installed_path.is_none());
        assert!(!target.exists());

        // Negative control: refuse to overwrite or remove a non-Harpia file.
        std::fs::write(&target, b"#!/bin/sh\necho 'unrelated tool 1.0'\n")?;
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755))?;
        assert!(cli_install_with_paths(Some(&bundled), &candidates, Some(&path_env)).is_err());
        assert!(cli_remove_with_paths(Some(&bundled), &candidates, Some(&path_env)).is_err());
        assert!(target.exists());

        let _ = std::fs::remove_dir_all(&root);
        Ok(())
    }

    #[test]
    fn parse_fc_list_output_deduplicates_sorts_and_filters_hidden_fonts() {
        let sample = "\
DejaVu Sans Mono,DejaVu Sans Mono Book
JetBrains Mono
.SF NS Mono
jetbrains mono
Fira Code, Fira Code Retina
";
        let fonts = parse_fc_list_output(sample);
        assert_eq!(
            fonts,
            vec![
                "DejaVu Sans Mono",
                "DejaVu Sans Mono Book",
                "Fira Code",
                "Fira Code Retina",
                "JetBrains Mono",
            ]
        );
    }

    #[test]
    fn sfnt_name_table_parser_extracts_utf16_family_name() -> Result<(), Box<dyn std::error::Error>>
    {
        let dir = std::env::temp_dir().join(format!("harpia-font-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir)?;
        let font_path = dir.join("Synthetic-Regular.ttf");

        // Build a minimal valid SFNT file containing only a `name` table with Windows UTF-16BE family "JetBrains Mono".
        let family_utf16: Vec<u8> = "JetBrains Mono"
            .encode_utf16()
            .flat_map(u16::to_be_bytes)
            .collect();
        let string_offset: u16 = 6 + 12; // name header (6) + 1 NameRecord (12)
        let mut name_table = Vec::new();
        name_table.extend_from_slice(&0u16.to_be_bytes()); // format 0
        name_table.extend_from_slice(&1u16.to_be_bytes()); // count = 1
        name_table.extend_from_slice(&string_offset.to_be_bytes());
        name_table.extend_from_slice(&3u16.to_be_bytes()); // platformID = Windows
        name_table.extend_from_slice(&1u16.to_be_bytes()); // encodingID = Unicode BMP
        name_table.extend_from_slice(&0x0409u16.to_be_bytes()); // languageID = en-US
        name_table.extend_from_slice(&1u16.to_be_bytes()); // nameID = Font Family
        name_table.extend_from_slice(&(family_utf16.len() as u16).to_be_bytes());
        name_table.extend_from_slice(&0u16.to_be_bytes()); // offset within string storage
        name_table.extend_from_slice(&family_utf16);

        let name_table_offset: u32 = 12 + 16; // offset table (12) + 1 table record (16)
        let mut sfnt = Vec::new();
        sfnt.extend_from_slice(b"\x00\x01\x00\x00"); // TrueType sfntVersion
        sfnt.extend_from_slice(&1u16.to_be_bytes()); // numTables = 1
        sfnt.extend_from_slice(&[0u8; 6]); // searchRange/entrySelector/rangeShift
        sfnt.extend_from_slice(b"name");
        sfnt.extend_from_slice(&0u32.to_be_bytes()); // checksum
        sfnt.extend_from_slice(&name_table_offset.to_be_bytes());
        sfnt.extend_from_slice(&(name_table.len() as u32).to_be_bytes());
        sfnt.extend_from_slice(&name_table);

        std::fs::write(&font_path, &sfnt)?;
        let extracted = extract_font_families_from_file(&font_path);
        assert_eq!(extracted, vec!["JetBrains Mono"]);

        // Non-SFNT file falls back cleanly to cleaned filename stem.
        let fallback_path = dir.join("Cascadia_Mono-Regular.otf");
        std::fs::write(&fallback_path, b"not-sfnt")?;
        assert_eq!(
            extract_font_families_from_file(&fallback_path),
            vec!["Cascadia Mono"]
        );

        let _ = std::fs::remove_dir_all(&dir);
        Ok(())
    }
}
