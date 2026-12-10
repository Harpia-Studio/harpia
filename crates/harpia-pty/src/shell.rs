use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use harpia_protocol::ImportedTerminalTheme;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use thiserror::Error;

const MAX_CONFIG_FILE_BYTES: u64 = 256 * 1024;
const MAX_KITTY_INCLUDE_DEPTH: usize = 8;

#[derive(Debug, Error)]
pub enum ShellConfigError {
    #[error("config file '{path}' could not be read: {source}")]
    ReadFailed {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("config file '{0}' exceeds 256 KiB safety cap")]
    FileTooLarge(PathBuf),
    #[error("unsupported terminal config source '{0}' (expected ghostty, kitty, or warp)")]
    UnsupportedSource(String),
    #[error("failed to parse {format_name} config: {detail}")]
    ParseFailed { format_name: String, detail: String },
}

/// Content-addressed shell integration script materializer (`zsh`, `bash`, `fish`, `pwsh`)
/// injecting OSC 7 (CWD) and OSC 777/133 prompt-ready barriers.
pub fn ensure_shell_integration_script(
    cache_dir: &Path,
    shell_name: &str,
) -> Result<PathBuf, std::io::Error> {
    let (ext, body) = match shell_name {
        "zsh" => (
            "zsh",
            r#"
__harpia_precmd() {
  printf '\033]7;file://%s%s\007' "${HOST:-localhost}" "$PWD"
  printf '\033]133;A\007\033]777;harpia-ready\007'
}
autoload -Uz add-zsh-hook 2>/dev/null && add-zsh-hook precmd __harpia_precmd
"#,
        ),
        "fish" => (
            "fish",
            r#"
function __harpia_prompt --on-event fish_prompt
  printf '\033]7;file://%s%s\007' (hostname) "$PWD"
  printf '\033]133;A\007\033]777;harpia-ready\007'
end
"#,
        ),
        "pwsh" | "powershell" => (
            "ps1",
            r#"
$esc = [char]27
$bel = [char]7
function global:prompt {
  $p = (Get-Location).ProviderPath
  Write-Host -NoNewline "$esc]7;file://localhost/$p$bel$esc]133;A$bel$esc]777;harpia-ready$bel"
  return "PS $p> "
}
"#,
        ),
        _ => (
            "bash",
            r#"
__harpia_prompt_cmd() {
  printf '\033]7;file://%s%s\007' "${HOSTNAME:-localhost}" "$PWD"
  printf '\033]133;A\007\033]777;harpia-ready\007'
}
PROMPT_COMMAND="__harpia_prompt_cmd${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
"#,
        ),
    };

    let digest = Sha256::digest(body.as_bytes());
    let mut short_hash = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut short_hash, "{b:02x}");
    }

    let dir = cache_dir.join("shell-integration");
    fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    let path = dir.join(format!("harpia-{ext}-{short_hash}.{ext}"));
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "shell integration script must be a regular non-symlink file",
                ));
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            use std::io::Write as _;
            let mut opts = fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(&path) {
                Ok(mut f) => {
                    f.write_all(body.as_bytes())?;
                    f.sync_all()?;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e),
            }
        }
        Err(err) => return Err(err),
    }
    Ok(path)
}

/// Imports a terminal theme/config from **Ghostty**, **Kitty** (with cycle-safe recursive `include`),
/// or **Warp** (YAML with 256 KiB cap).
pub fn import_terminal_theme(
    source: &str,
    path: &Path,
) -> Result<ImportedTerminalTheme, ShellConfigError> {
    match source.trim().to_ascii_lowercase().as_str() {
        "ghostty" => import_ghostty_config(path),
        "kitty" => import_kitty_config(path),
        "warp" => import_warp_theme(path),
        other => Err(ShellConfigError::UnsupportedSource(other.to_owned())),
    }
}

fn read_bounded_utf8(path: &Path) -> Result<String, ShellConfigError> {
    use std::io::Read;
    let meta = fs::metadata(path).map_err(|source| ShellConfigError::ReadFailed {
        path: path.to_path_buf(),
        source,
    })?;
    if !meta.is_file() {
        return Err(ShellConfigError::ReadFailed {
            path: path.to_path_buf(),
            source: std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "config path must be a regular file",
            ),
        });
    }
    if meta.len() > MAX_CONFIG_FILE_BYTES {
        return Err(ShellConfigError::FileTooLarge(path.to_path_buf()));
    }
    let file = fs::File::open(path).map_err(|source| ShellConfigError::ReadFailed {
        path: path.to_path_buf(),
        source,
    })?;
    let mut buf = Vec::new();
    file.take(MAX_CONFIG_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|source| ShellConfigError::ReadFailed {
            path: path.to_path_buf(),
            source,
        })?;
    if u64::try_from(buf.len()).unwrap_or(u64::MAX) > MAX_CONFIG_FILE_BYTES {
        return Err(ShellConfigError::FileTooLarge(path.to_path_buf()));
    }
    String::from_utf8(buf).map_err(|err| ShellConfigError::ParseFailed {
        format_name: "utf8".to_owned(),
        detail: err.to_string(),
    })
}

fn import_ghostty_config(path: &Path) -> Result<ImportedTerminalTheme, ShellConfigError> {
    let text = read_bounded_utf8(path)?;
    let mut theme = ImportedTerminalTheme {
        source: "ghostty".to_owned(),
        name: file_stem_name(path, "Ghostty"),
        background: None,
        foreground: None,
        cursor: None,
        font_family: None,
        font_size: None,
        ansi_palette: vec![String::new(); 16],
    };

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, v)) = trimmed.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim().trim_matches('"');
        match key {
            "background" => theme.background = Some(val.to_owned()),
            "foreground" => theme.foreground = Some(val.to_owned()),
            "cursor-color" => theme.cursor = Some(val.to_owned()),
            "font-family" => theme.font_family = Some(val.to_owned()),
            "font-size" => theme.font_size = val.parse::<u16>().ok(),
            "palette" => {
                if let Some((idx_str, color)) = val.split_once('=')
                    && let Ok(idx) = idx_str.trim().parse::<usize>()
                    && idx < 16
                {
                    theme.ansi_palette[idx] = color.trim().to_owned();
                }
            }
            _ => {}
        }
    }

    if theme.ansi_palette.iter().all(String::is_empty) {
        theme.ansi_palette.clear();
    }
    Ok(theme)
}

fn import_kitty_config(path: &Path) -> Result<ImportedTerminalTheme, ShellConfigError> {
    let mut theme = ImportedTerminalTheme {
        source: "kitty".to_owned(),
        name: file_stem_name(path, "Kitty"),
        background: None,
        foreground: None,
        cursor: None,
        font_family: None,
        font_size: None,
        ansi_palette: vec![String::new(); 16],
    };
    let mut visited = HashSet::new();
    let root_dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .and_then(|p| fs::canonicalize(p).ok())
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    parse_kitty_recursive(path, &root_dir, 0, &mut visited, &mut theme)?;
    if theme.ansi_palette.iter().all(String::is_empty) {
        theme.ansi_palette.clear();
    }
    Ok(theme)
}

fn parse_kitty_recursive(
    path: &Path,
    root_dir: &Path,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    theme: &mut ImportedTerminalTheme,
) -> Result<(), ShellConfigError> {
    if depth > MAX_KITTY_INCLUDE_DEPTH {
        return Ok(());
    }
    let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if !visited.insert(canon.clone()) {
        return Ok(());
    }
    let text = read_bounded_utf8(&canon)?;
    let base_dir = canon.parent().unwrap_or(root_dir);

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let Some(key) = parts.next() else {
            continue;
        };
        let val = parts.next().unwrap_or("").trim();
        if key == "include" && !val.is_empty() {
            let candidate = base_dir.join(val);
            if let Ok(resolved) = fs::canonicalize(&candidate)
                && resolved.starts_with(root_dir)
                && resolved.is_file()
            {
                parse_kitty_recursive(&resolved, root_dir, depth + 1, visited, theme)?;
            }
            continue;
        }
        match key {
            "background" => theme.background = Some(val.to_owned()),
            "foreground" => theme.foreground = Some(val.to_owned()),
            "cursor" => theme.cursor = Some(val.to_owned()),
            "font_family" => theme.font_family = Some(val.to_owned()),
            "font_size" => {
                theme.font_size = val
                    .parse::<f32>()
                    .ok()
                    .filter(|f| f.is_finite() && (4.0..=128.0).contains(f))
                    .map(|f| f.round() as u16);
            }
            _ if key.starts_with("color") => {
                if let Ok(idx) = key.trim_start_matches("color").parse::<usize>()
                    && idx < 16
                {
                    theme.ansi_palette[idx] = val.to_owned();
                }
            }
            _ => {}
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct WarpThemeYaml {
    name: Option<String>,
    background: Option<String>,
    foreground: Option<String>,
    accent: Option<String>,
}

fn import_warp_theme(path: &Path) -> Result<ImportedTerminalTheme, ShellConfigError> {
    let text = read_bounded_utf8(path)?;
    let parsed: WarpThemeYaml =
        serde_yaml::from_str(&text).map_err(|err| ShellConfigError::ParseFailed {
            format_name: "warp".to_owned(),
            detail: err.to_string(),
        })?;
    Ok(ImportedTerminalTheme {
        source: "warp".to_owned(),
        name: parsed.name.unwrap_or_else(|| file_stem_name(path, "Warp")),
        background: parsed.background,
        foreground: parsed.foreground,
        cursor: parsed.accent,
        font_family: None,
        font_size: None,
        ansi_palette: Vec::new(),
    })
}

fn file_stem_name(path: &Path, fallback: &str) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_ghostty_kitty_recursive_include_and_warp_themes() {
        let dir = std::env::temp_dir().join(format!("harpia-themes-{}", uuid::Uuid::new_v4()));
        let _ = fs::create_dir_all(&dir);

        let ghostty = dir.join("config");
        let _ = fs::write(
            &ghostty,
            "background = #0F1115\nforeground = #FFFFFF\ncursor-color = #D9531E\nfont-size = 14\npalette = 0=#000000\n",
        );
        let g = import_terminal_theme("ghostty", &ghostty);
        assert!(g.is_ok());
        if let Ok(t) = g {
            assert_eq!(t.background.as_deref(), Some("#0F1115"));
            assert_eq!(t.cursor.as_deref(), Some("#D9531E"));
            assert_eq!(t.font_size, Some(14));
            assert_eq!(t.ansi_palette.first().map(String::as_str), Some("#000000"));
        }

        // Kitty with recursive include + cycle safety
        let kitty_theme = dir.join("colors.conf");
        let kitty_main = dir.join("kitty.conf");
        let _ = fs::write(
            &kitty_theme,
            "background #111318\ninclude kitty.conf\ncolor1 #D9531E\n",
        );
        let _ = fs::write(
            &kitty_main,
            "include colors.conf\nfont_family JetBrains Mono\n",
        );
        let k = import_terminal_theme("kitty", &kitty_main);
        assert!(k.is_ok());
        if let Ok(t) = k {
            assert_eq!(t.background.as_deref(), Some("#111318"));
            assert_eq!(t.font_family.as_deref(), Some("JetBrains Mono"));
            assert_eq!(t.ansi_palette.get(1).map(String::as_str), Some("#D9531E"));
        }

        // Warp YAML theme
        let warp = dir.join("harpia.yaml");
        let _ = fs::write(
            &warp,
            "name: Harpia Dark\nbackground: '#0F1115'\nforeground: '#FFFFFF'\naccent: '#D9531E'\n",
        );
        let w = import_terminal_theme("warp", &warp);
        assert!(w.is_ok());
        if let Ok(t) = w {
            assert_eq!(t.name, "Harpia Dark");
            assert_eq!(t.cursor.as_deref(), Some("#D9531E"));
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
