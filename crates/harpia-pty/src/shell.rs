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

/// Extracts the lowercased shell executable stem across Unix and Windows paths
/// (e.g., `C:\Windows\...\powershell.exe` -> `powershell`, `/bin/zsh` -> `zsh`).
pub fn normalize_shell_name(shell: &str) -> String {
    let trimmed = shell.trim();
    let base = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    let lower = base.to_ascii_lowercase();
    let stripped = lower.strip_suffix(".exe").unwrap_or(&lower);
    if stripped.is_empty() {
        "sh".to_owned()
    } else {
        stripped.to_owned()
    }
}

/// Content-addressed shell integration script materializer (`zsh`, `bash`, `fish`, `pwsh`)
/// injecting OSC 7 (CWD) and OSC 777/133 prompt-ready barriers.
pub fn ensure_shell_integration_script(
    cache_dir: &Path,
    shell_name: &str,
) -> Result<PathBuf, std::io::Error> {
    let normalized = normalize_shell_name(shell_name);
    let (ext, body) = match normalized.as_str() {
        "zsh" => (
            "zsh",
            r#"
if [[ -z "${__HARPIA_ZSH_INTEGRATION_LOADED:-}" ]]; then
  __HARPIA_ZSH_INTEGRATION_LOADED=1
  __harpia_precmd() {
    local __harpia_ec=$?
    printf '\033]7;file://%s%s\007' "${HOST:-localhost}" "$PWD"
    printf '\033]133;A\007\033]777;harpia-ready\007'
    return "$__harpia_ec"
  }
  autoload -Uz add-zsh-hook 2>/dev/null && add-zsh-hook precmd __harpia_precmd
fi
"#,
        ),
        "fish" => (
            "fish",
            r#"
if not set -q __HARPIA_FISH_INTEGRATION_LOADED
  set -g __HARPIA_FISH_INTEGRATION_LOADED 1
  function __harpia_prompt --on-event fish_prompt
    set -l __harpia_ec $status
    printf '\033]7;file://%s%s\007' (hostname) "$PWD"
    printf '\033]133;A\007\033]777;harpia-ready\007'
    return $__harpia_ec
  end
end
"#,
        ),
        "pwsh" | "powershell" => (
            "ps1",
            r#"
if (-not $global:__harpia_prompt_wrapped) {
  $global:__harpia_prompt_wrapped = $true
  $global:__harpia_orig_prompt = $function:prompt
  function global:prompt {
    $__harpia_ec = $global:LASTEXITCODE
    $esc = [char]27
    $bel = [char]7
    $p = (Get-Location).ProviderPath
    $uriPath = ($p -replace '\\', '/').TrimStart('/')
    Write-Host -NoNewline "$esc]7;file://localhost/$uriPath$bel$esc]133;A$bel$esc]777;harpia-ready$bel"
    $global:LASTEXITCODE = $__harpia_ec
    if ($null -ne $global:__harpia_orig_prompt) {
      & $global:__harpia_orig_prompt
    } else {
      "PS $p> "
    }
  }
}
"#,
        ),
        _ => (
            "bash",
            r#"
if [ -z "${__HARPIA_BASH_INTEGRATION_LOADED:-}" ]; then
  __HARPIA_BASH_INTEGRATION_LOADED=1
  if [ -r /etc/bash.bashrc ]; then
    source /etc/bash.bashrc
  fi
  if [ -r "${HOME}/.bashrc" ]; then
    source "${HOME}/.bashrc"
  fi
  __harpia_prompt_cmd() {
    local __harpia_ec=$?
    printf '\033]7;file://%s%s\007' "${HOSTNAME:-localhost}" "$PWD"
    printf '\033]133;A\007\033]777;harpia-ready\007'
    return "$__harpia_ec"
  }
  if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" =~ "declare -a" ]]; then
    PROMPT_COMMAND=(__harpia_prompt_cmd "${PROMPT_COMMAND[@]}")
  elif [ -n "${PROMPT_COMMAND:-}" ]; then
    PROMPT_COMMAND="__harpia_prompt_cmd;${PROMPT_COMMAND#;}"
  else
    PROMPT_COMMAND="__harpia_prompt_cmd"
  fi
fi
"#,
        ),
    };

    let short_hash = short_sha256_hex(body.as_bytes());
    let dir = ensure_private_dir(&cache_dir.join("shell-integration"))?;
    let path = dir.join(format!("harpia-{ext}-{short_hash}.{ext}"));
    write_content_file(&path, body)?;
    Ok(path)
}

/// Content-addressed `ZDOTDIR` directory for `zsh` shell integration that sources the user's
/// original `.zshenv`, `.zprofile`, `.zshrc`, and `.zlogin`, restores `ZDOTDIR` cleanly, and
/// then loads `$HARPIA_SHELL_INTEGRATION`.
pub fn ensure_zsh_zdotdir(cache_dir: &Path) -> Result<PathBuf, std::io::Error> {
    const ZSHENV: &str = r#"__harpia_zdotdir="${HARPIA_ZDOTDIR:-}"
if [[ -n "${HARPIA_ORIG_ZDOTDIR+x}" ]]; then
  export ZDOTDIR="$HARPIA_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
if [[ -r "${ZDOTDIR:-$HOME}/.zshenv" ]]; then
  source "${ZDOTDIR:-$HOME}/.zshenv"
fi
if [[ -o interactive && -n "$__harpia_zdotdir" ]]; then
  if [[ -n "${ZDOTDIR+x}" ]]; then
    export HARPIA_ORIG_ZDOTDIR="$ZDOTDIR"
  else
    unset HARPIA_ORIG_ZDOTDIR
  fi
  export ZDOTDIR="$__harpia_zdotdir"
else
  unset HARPIA_ORIG_ZDOTDIR HARPIA_ZDOTDIR
fi
unset __harpia_zdotdir
"#;

    const ZPROFILE: &str = r#"if [[ -r "${HARPIA_ORIG_ZDOTDIR:-$HOME}/.zprofile" ]]; then
  source "${HARPIA_ORIG_ZDOTDIR:-$HOME}/.zprofile"
fi
"#;

    const ZSHRC: &str = r#"if [[ -n "${HARPIA_ORIG_ZDOTDIR+x}" ]]; then
  export ZDOTDIR="$HARPIA_ORIG_ZDOTDIR"
else
  unset ZDOTDIR
fi
unset HARPIA_ORIG_ZDOTDIR HARPIA_ZDOTDIR
if [[ -r "${ZDOTDIR:-$HOME}/.zshrc" ]]; then
  source "${ZDOTDIR:-$HOME}/.zshrc"
fi
if [[ -n "${HARPIA_SHELL_INTEGRATION:-}" && -r "$HARPIA_SHELL_INTEGRATION" ]]; then
  source "$HARPIA_SHELL_INTEGRATION"
fi
"#;

    const ZLOGIN: &str = r#"if [[ -r "${HARPIA_ORIG_ZDOTDIR:-$HOME}/.zlogin" ]]; then
  source "${HARPIA_ORIG_ZDOTDIR:-$HOME}/.zlogin"
fi
"#;

    let files = [
        (".zshenv", ZSHENV),
        (".zprofile", ZPROFILE),
        (".zshrc", ZSHRC),
        (".zlogin", ZLOGIN),
    ];

    let mut hasher = Sha256::new();
    for (name, body) in files {
        hasher.update(name.as_bytes());
        hasher.update(b"\0");
        hasher.update(body.as_bytes());
        hasher.update(b"\0");
    }
    let digest = hasher.finalize();
    let short_hash = format_hex_prefix(&digest);

    let root = ensure_private_dir(&cache_dir.join("shell-integration"))?;
    let zdotdir = ensure_private_dir(&root.join(format!("zsh-{short_hash}")))?;
    for (name, body) in files {
        write_content_file(&zdotdir.join(name), body)?;
    }
    Ok(zdotdir)
}

fn short_sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    format_hex_prefix(&digest)
}

fn format_hex_prefix(digest: &[u8]) -> String {
    let mut short_hash = String::with_capacity(16);
    for b in digest.iter().take(8) {
        use std::fmt::Write as _;
        let _ = write!(&mut short_hash, "{b:02x}");
    }
    short_hash
}

fn ensure_private_dir(dir: &Path) -> Result<PathBuf, std::io::Error> {
    if let Ok(meta) = fs::symlink_metadata(dir)
        && (meta.file_type().is_symlink() || !meta.file_type().is_dir())
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "shell integration directory must be a regular non-symlink directory",
        ));
    }
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(dir.to_path_buf())
}

fn write_content_file(path: &Path, body: &str) -> Result<(), std::io::Error> {
    match fs::symlink_metadata(path) {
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
            match opts.open(path) {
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
    Ok(())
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

    #[test]
    fn normalizes_shell_names_and_materializes_shell_integration_files() {
        assert_eq!(normalize_shell_name("/bin/zsh"), "zsh");
        assert_eq!(normalize_shell_name("/usr/bin/bash"), "bash");
        assert_eq!(
            normalize_shell_name(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"),
            "powershell"
        );
        assert_eq!(normalize_shell_name("PWSH.EXE"), "pwsh");
        assert_eq!(normalize_shell_name("bash.exe"), "bash");
        assert_eq!(normalize_shell_name(""), "sh");

        let dir = std::env::temp_dir().join(format!("harpia-shell-int-{}", uuid::Uuid::new_v4()));
        let ps = ensure_shell_integration_script(&dir, "powershell.exe");
        assert!(ps.is_ok());
        if let Ok(ps_path) = ps {
            assert_eq!(ps_path.extension().and_then(|e| e.to_str()), Some("ps1"));
            let body = fs::read_to_string(&ps_path).unwrap_or_default();
            assert!(body.contains("$global:__harpia_orig_prompt = $function:prompt"));
            assert!(body.contains("LASTEXITCODE"));
        }

        let bash = ensure_shell_integration_script(&dir, "/usr/bin/bash");
        assert!(bash.is_ok());
        if let Ok(bash_path) = bash {
            let body = fs::read_to_string(&bash_path).unwrap_or_default();
            assert!(body.contains("source \"${HOME}/.bashrc\""));
            assert!(body.contains("declare -a"));
        }

        let zdot = ensure_zsh_zdotdir(&dir);
        assert!(zdot.is_ok());
        if let Ok(zdot_dir) = zdot {
            let zshrc = fs::read_to_string(zdot_dir.join(".zshrc")).unwrap_or_default();
            assert!(zshrc.contains("HARPIA_ORIG_ZDOTDIR"));
            assert!(zshrc.contains("${ZDOTDIR:-$HOME}/.zshrc"));
            assert!(zshrc.contains("HARPIA_SHELL_INTEGRATION"));
            assert!(zdot_dir.join(".zshenv").is_file());
            assert!(zdot_dir.join(".zprofile").is_file());
            assert!(zdot_dir.join(".zlogin").is_file());
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
