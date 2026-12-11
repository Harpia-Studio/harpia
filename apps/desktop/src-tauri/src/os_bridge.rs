use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;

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
            Command::new(format!("{chosen}.cmd"))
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
        match Command::new("powershell.exe")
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
        let Ok(output) = Command::new("powershell.exe")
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
}
