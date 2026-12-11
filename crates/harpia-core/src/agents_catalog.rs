use std::collections::BTreeMap;
#[cfg(not(windows))]
use std::path::Path;
use std::path::PathBuf;
use std::sync::OnceLock;

use harpia_protocol::{
    AgentCapabilities, AgentDefinition, AgentSurface, DetectedAgentInfo, ForkCapability,
    PromptInjectionMode,
};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AgentCatalogError {
    #[error("unknown agent '{0}'")]
    UnknownAgent(String),
    #[error("invalid agent definition '{id}': {reason}")]
    InvalidDefinition { id: String, reason: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentLaunchSpec {
    pub program: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub stdin_prompt: Option<String>,
}

/// Validates Harpia capability invariants so misconfigured agents fail fast.
pub fn validate_agent_definition(def: &AgentDefinition) -> Result<(), AgentCatalogError> {
    if def.id.trim().is_empty() || def.launch_cmd.is_empty() {
        return Err(AgentCatalogError::InvalidDefinition {
            id: def.id.clone(),
            reason: "id and launch_cmd must be non-empty".to_owned(),
        });
    }
    if matches!(
        def.capabilities.fork,
        ForkCapability::Checkpoint | ForkCapability::Tip
    ) && !def.capabilities.copy_conversation
    {
        return Err(AgentCatalogError::InvalidDefinition {
            id: def.id.clone(),
            reason: "non-portable fork requires copy_conversation capability".to_owned(),
        });
    }
    Ok(())
}

/// Cached built-in catalog of supported TUI/PTY, Native Structured, and ACP agents.
pub fn builtin_agent_catalog_ref() -> &'static [AgentDefinition] {
    static CATALOG: OnceLock<Vec<AgentDefinition>> = OnceLock::new();
    CATALOG.get_or_init(build_builtin_agent_catalog)
}

/// Built-in catalog of supported TUI/PTY, Native Structured, and ACP agents.
pub fn builtin_agent_catalog() -> Vec<AgentDefinition> {
    builtin_agent_catalog_ref().to_vec()
}

fn build_builtin_agent_catalog() -> Vec<AgentDefinition> {
    let mut catalog = vec![
        AgentDefinition {
            id: "claude".to_owned(),
            name: "Claude Code".to_owned(),
            surface: AgentSurface::Structured,
            detect_cmd: "claude".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["claude".to_owned()],
            prompt_injection_mode: PromptInjectionMode::Argv,
            draft_prompt_flag: Some("--prefill".to_owned()),
            draft_prompt_env_var: None,
            account_home_env_var: Some("CLAUDE_CONFIG_DIR".to_owned()),
            preflight_trust: true,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Checkpoint,
                copy_conversation: true,
                compact: true,
                rewind: true,
                steering: true,
                supports_multi_account: true,
            },
        },
        AgentDefinition {
            id: "codex".to_owned(),
            name: "OpenAI Codex".to_owned(),
            surface: AgentSurface::Structured,
            detect_cmd: "codex".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["codex".to_owned()],
            prompt_injection_mode: PromptInjectionMode::Argv,
            draft_prompt_flag: None,
            draft_prompt_env_var: None,
            account_home_env_var: Some("CODEX_HOME".to_owned()),
            preflight_trust: true,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Tip,
                copy_conversation: true,
                compact: true,
                rewind: true,
                steering: true,
                supports_multi_account: true,
            },
        },
        AgentDefinition {
            id: "pi".to_owned(),
            name: "Pi Coding Agent".to_owned(),
            surface: AgentSurface::Structured,
            detect_cmd: "pi".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["pi".to_owned()],
            prompt_injection_mode: PromptInjectionMode::FlagInteractive,
            draft_prompt_flag: None,
            draft_prompt_env_var: Some("HARPIA_PI_PREFILL".to_owned()),
            account_home_env_var: None,
            preflight_trust: false,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Portable,
                copy_conversation: true,
                compact: true,
                rewind: true,
                steering: true,
                supports_multi_account: false,
            },
        },
        AgentDefinition {
            id: "gemini".to_owned(),
            name: "Gemini CLI".to_owned(),
            surface: AgentSurface::Acp,
            detect_cmd: "gemini".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["gemini".to_owned()],
            prompt_injection_mode: PromptInjectionMode::FlagPromptInteractive,
            draft_prompt_flag: Some("-i".to_owned()),
            draft_prompt_env_var: None,
            account_home_env_var: Some("GEMINI_CONFIG_DIR".to_owned()),
            preflight_trust: true,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Portable,
                copy_conversation: true,
                compact: true,
                rewind: true,
                steering: true,
                supports_multi_account: true,
            },
        },
        AgentDefinition {
            id: "antigravity".to_owned(),
            name: "Antigravity CLI".to_owned(),
            surface: AgentSurface::Acp,
            detect_cmd: "agy".to_owned(),
            detect_cmd_aliases: vec!["antigravity".to_owned()],
            launch_cmd: vec!["agy".to_owned()],
            prompt_injection_mode: PromptInjectionMode::Argv,
            draft_prompt_flag: None,
            draft_prompt_env_var: None,
            account_home_env_var: None,
            preflight_trust: true,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Portable,
                copy_conversation: true,
                compact: true,
                rewind: true,
                steering: true,
                supports_multi_account: false,
            },
        },
        AgentDefinition {
            id: "opencode".to_owned(),
            name: "OpenCode".to_owned(),
            surface: AgentSurface::Acp,
            detect_cmd: "opencode".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["opencode".to_owned()],
            prompt_injection_mode: PromptInjectionMode::FlagPrompt,
            draft_prompt_flag: Some("--prompt".to_owned()),
            draft_prompt_env_var: None,
            account_home_env_var: None,
            preflight_trust: false,
            suppress_osc_color_query_replies: true,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Portable,
                copy_conversation: true,
                compact: true,
                rewind: false,
                steering: true,
                supports_multi_account: false,
            },
        },
        AgentDefinition {
            id: "cursor".to_owned(),
            name: "Cursor Agent".to_owned(),
            surface: AgentSurface::Acp,
            detect_cmd: "cursor-agent".to_owned(),
            detect_cmd_aliases: vec!["agent".to_owned()],
            launch_cmd: vec!["cursor-agent".to_owned()],
            prompt_injection_mode: PromptInjectionMode::Argv,
            draft_prompt_flag: None,
            draft_prompt_env_var: None,
            account_home_env_var: Some("CURSOR_CONFIG_DIR".to_owned()),
            preflight_trust: true,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Portable,
                copy_conversation: true,
                compact: false,
                rewind: false,
                steering: true,
                supports_multi_account: true,
            },
        },
        AgentDefinition {
            id: "copilot".to_owned(),
            name: "GitHub Copilot CLI".to_owned(),
            surface: AgentSurface::Acp,
            detect_cmd: "copilot".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["copilot".to_owned()],
            prompt_injection_mode: PromptInjectionMode::FlagPrompt,
            draft_prompt_flag: Some("-p".to_owned()),
            draft_prompt_env_var: None,
            account_home_env_var: None,
            preflight_trust: false,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Portable,
                copy_conversation: true,
                compact: false,
                rewind: false,
                steering: false,
                supports_multi_account: false,
            },
        },
        AgentDefinition {
            id: "qwen-code".to_owned(),
            name: "Qwen Code".to_owned(),
            surface: AgentSurface::Acp,
            detect_cmd: "qwen".to_owned(),
            detect_cmd_aliases: vec!["qwen-code".to_owned()],
            launch_cmd: vec!["qwen".to_owned()],
            prompt_injection_mode: PromptInjectionMode::FlagPromptInteractive,
            draft_prompt_flag: Some("-i".to_owned()),
            draft_prompt_env_var: None,
            account_home_env_var: None,
            preflight_trust: false,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Portable,
                copy_conversation: true,
                compact: true,
                rewind: false,
                steering: true,
                supports_multi_account: false,
            },
        },
        AgentDefinition {
            id: "droid".to_owned(),
            name: "Factory Droid".to_owned(),
            surface: AgentSurface::Acp,
            detect_cmd: "droid".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["droid".to_owned()],
            prompt_injection_mode: PromptInjectionMode::Argv,
            draft_prompt_flag: None,
            draft_prompt_env_var: None,
            account_home_env_var: None,
            preflight_trust: false,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Portable,
                copy_conversation: true,
                compact: false,
                rewind: false,
                steering: false,
                supports_multi_account: false,
            },
        },
        AgentDefinition {
            id: "amp".to_owned(),
            name: "Sourcegraph Amp".to_owned(),
            surface: AgentSurface::Tui,
            detect_cmd: "amp".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["amp".to_owned()],
            prompt_injection_mode: PromptInjectionMode::StdinAfterStart,
            draft_prompt_flag: None,
            draft_prompt_env_var: None,
            account_home_env_var: None,
            preflight_trust: false,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::None,
                copy_conversation: false,
                compact: false,
                rewind: false,
                steering: false,
                supports_multi_account: false,
            },
        },
        AgentDefinition {
            id: "goose".to_owned(),
            name: "Goose".to_owned(),
            surface: AgentSurface::Acp,
            detect_cmd: "goose".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["goose".to_owned(), "session".to_owned()],
            prompt_injection_mode: PromptInjectionMode::StdinAfterStart,
            draft_prompt_flag: None,
            draft_prompt_env_var: None,
            account_home_env_var: None,
            preflight_trust: false,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Portable,
                copy_conversation: true,
                compact: false,
                rewind: false,
                steering: false,
                supports_multi_account: false,
            },
        },
        AgentDefinition {
            id: "aider".to_owned(),
            name: "Aider".to_owned(),
            surface: AgentSurface::Tui,
            detect_cmd: "aider".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["aider".to_owned()],
            prompt_injection_mode: PromptInjectionMode::FlagPrompt,
            draft_prompt_flag: Some("--message".to_owned()),
            draft_prompt_env_var: None,
            account_home_env_var: None,
            preflight_trust: false,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::None,
                copy_conversation: false,
                compact: false,
                rewind: false,
                steering: false,
                supports_multi_account: false,
            },
        },
        AgentDefinition {
            id: "grok".to_owned(),
            name: "Grok CLI".to_owned(),
            surface: AgentSurface::Tui,
            detect_cmd: "grok".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["grok".to_owned()],
            prompt_injection_mode: PromptInjectionMode::Argv,
            draft_prompt_flag: None,
            draft_prompt_env_var: None,
            account_home_env_var: Some("GROK_HOME".to_owned()),
            preflight_trust: false,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::None,
                copy_conversation: false,
                compact: false,
                rewind: false,
                steering: false,
                supports_multi_account: true,
            },
        },
        AgentDefinition {
            id: "kimi".to_owned(),
            name: "Kimi CLI".to_owned(),
            surface: AgentSurface::Acp,
            detect_cmd: "kimi".to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec!["kimi".to_owned()],
            prompt_injection_mode: PromptInjectionMode::FlagPrompt,
            draft_prompt_flag: Some("-p".to_owned()),
            draft_prompt_env_var: None,
            account_home_env_var: None,
            preflight_trust: false,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: ForkCapability::Portable,
                copy_conversation: true,
                compact: false,
                rewind: false,
                steering: false,
                supports_multi_account: false,
            },
        },
    ];

    // Full 35-provider parity additions (ACP & CLI agents)
    let extended_specs: &[(&str, &str, &str, AgentSurface)] = &[
        ("opencode2", "OpenCode v2", "opencode", AgentSurface::Acp),
        ("omp", "Oh My Pi", "omp", AgentSurface::Acp),
        ("hermes", "Hermes Agent", "hermes", AgentSurface::Acp),
        ("kiro", "Kiro CLI", "kiro", AgentSurface::Acp),
        ("devin", "Devin CLI", "devin", AgentSurface::Acp),
        ("cline", "Cline CLI", "cline", AgentSurface::Acp),
        ("auggie", "Auggie", "auggie", AgentSurface::Acp),
        ("codebuddy", "CodeBuddy", "codebuddy", AgentSurface::Acp),
        (
            "command-code",
            "Command Code",
            "command-code",
            AgentSurface::Tui,
        ),
        ("deepseek", "DeepSeek CLI", "deepseek", AgentSurface::Tui),
        ("dsh", "DSH Agent", "dsh", AgentSurface::Acp),
        ("jcode", "JCode", "jcode", AgentSurface::Tui),
        ("kilo", "Kilo Code", "kilo", AgentSurface::Acp),
        ("mimo", "MiMo CLI", "mimo", AgentSurface::Acp),
        ("minimax", "MiniMax CLI", "minimax", AgentSurface::Tui),
        ("muse", "Muse CLI", "muse", AgentSurface::Tui),
        ("openclaude", "OpenClaude", "openclaude", AgentSurface::Tui),
        ("qoder", "Qoder CLI", "qoder", AgentSurface::Tui),
        ("qoder-cn", "Qoder CN", "qoder-cn", AgentSurface::Acp),
        ("zcode", "ZCode", "zcode", AgentSurface::Tui),
    ];

    for (id, name, bin, surface) in extended_specs {
        let is_acp = *surface == AgentSurface::Acp;
        catalog.push(AgentDefinition {
            id: (*id).to_owned(),
            name: (*name).to_owned(),
            surface: *surface,
            detect_cmd: (*bin).to_owned(),
            detect_cmd_aliases: vec![],
            launch_cmd: vec![(*bin).to_owned()],
            prompt_injection_mode: PromptInjectionMode::Argv,
            draft_prompt_flag: None,
            draft_prompt_env_var: None,
            account_home_env_var: None,
            preflight_trust: false,
            suppress_osc_color_query_replies: false,
            capabilities: AgentCapabilities {
                fork: if is_acp {
                    ForkCapability::Portable
                } else {
                    ForkCapability::None
                },
                copy_conversation: is_acp,
                compact: is_acp,
                rewind: false,
                steering: is_acp,
                supports_multi_account: false,
            },
        });
    }

    catalog
}

pub fn find_agent_definition(agent_id: &str) -> Result<AgentDefinition, AgentCatalogError> {
    let target = agent_id.trim().to_ascii_lowercase();
    builtin_agent_catalog()
        .into_iter()
        .find(|d| d.id == target)
        .ok_or_else(|| AgentCatalogError::UnknownAgent(agent_id.to_owned()))
}

pub fn detect_installed_agents() -> Vec<DetectedAgentInfo> {
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    let dirs: Vec<PathBuf> = std::env::split_paths(&path_var).collect();
    builtin_agent_catalog()
        .into_iter()
        .map(|def| {
            let mut candidates = Vec::with_capacity(1 + def.detect_cmd_aliases.len());
            candidates.push(def.detect_cmd.as_str());
            for alias in &def.detect_cmd_aliases {
                candidates.push(alias.as_str());
            }
            let resolved = candidates
                .into_iter()
                .find_map(|cmd| resolve_in_path(cmd, &dirs));
            DetectedAgentInfo {
                installed: resolved.is_some(),
                resolved_path: resolved.map(|p| p.display().to_string()),
                definition: def,
            }
        })
        .collect()
}

fn resolve_in_path(cmd: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    if cmd.trim().is_empty() {
        return None;
    }
    for dir in dirs {
        #[cfg(windows)]
        {
            for ext in ["", ".exe", ".cmd", ".bat"] {
                let p = dir.join(format!("{cmd}{ext}"));
                if p.is_file() {
                    return Some(p);
                }
            }
        }
        #[cfg(not(windows))]
        {
            let p = dir.join(cmd);
            if is_executable_file(&p) {
                return Some(p);
            }
        }
    }
    None
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111 != 0))
        .unwrap_or(false)
}

#[cfg(not(any(unix, windows)))]
fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

/// Builds a safe, structured launch specification for spawning an agent in a workspace PTY.
pub fn build_launch_spec(
    def: &AgentDefinition,
    prompt: Option<&str>,
    account_home_dir: Option<&str>,
) -> Result<AgentLaunchSpec, AgentCatalogError> {
    validate_agent_definition(def)?;
    let program = def.launch_cmd[0].clone();
    let mut args: Vec<String> = def.launch_cmd[1..].to_vec();
    let mut env = BTreeMap::new();
    let mut stdin_prompt = None;

    if let Some(home) = account_home_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let Some(ref env_key) = def.account_home_env_var else {
            return Err(AgentCatalogError::InvalidDefinition {
                id: def.id.clone(),
                reason: "agent does not support isolated account home directories".to_owned(),
            });
        };
        env.insert(env_key.clone(), home.to_owned());
    }
    if def.suppress_osc_color_query_replies {
        env.insert("HARPIA_SUPPRESS_OSC_COLOR_QUERY".to_owned(), "1".to_owned());
    }

    if let Some(p) = prompt.map(str::trim).filter(|s| !s.is_empty()) {
        match def.prompt_injection_mode {
            PromptInjectionMode::Argv => {
                args.push("--".to_owned());
                args.push(p.to_owned());
            }
            PromptInjectionMode::FlagPrompt | PromptInjectionMode::FlagPromptInteractive => {
                if let Some(ref flag) = def.draft_prompt_flag {
                    args.push(flag.clone());
                }
                args.push(p.to_owned());
            }
            PromptInjectionMode::FlagInteractive => {
                if let Some(ref env_key) = def.draft_prompt_env_var {
                    env.insert(env_key.clone(), p.to_owned());
                } else {
                    args.push(p.to_owned());
                }
            }
            PromptInjectionMode::StdinAfterStart => {
                stdin_prompt = Some(p.to_owned());
            }
        }
    }

    Ok(AgentLaunchSpec {
        program,
        args,
        env,
        stdin_prompt,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_catalog_satisfies_all_capability_invariants() {
        let catalog = builtin_agent_catalog();
        assert!(catalog.len() >= 15);
        for def in &catalog {
            assert!(
                validate_agent_definition(def).is_ok(),
                "invalid builtin agent: {}",
                def.id
            );
        }
    }

    #[test]
    fn rejects_non_portable_fork_without_copy_conversation() {
        let res = find_agent_definition("claude");
        assert!(res.is_ok());
        let Ok(mut bad) = res else { return };
        bad.capabilities.copy_conversation = false;
        assert!(matches!(
            validate_agent_definition(&bad),
            Err(AgentCatalogError::InvalidDefinition { .. })
        ));
    }

    #[test]
    fn builds_launch_spec_with_account_home_and_safe_argv_separator() {
        let res = find_agent_definition("claude");
        assert!(res.is_ok());
        let Ok(claude) = res else { return };
        let spec_res = build_launch_spec(
            &claude,
            Some("--dangerous-flag"),
            Some("/tmp/claude-acct-1"),
        );
        assert!(spec_res.is_ok());
        let Ok(spec) = spec_res else { return };
        assert_eq!(spec.program, "claude");
        assert_eq!(spec.args, vec!["--", "--dangerous-flag"]);
        assert_eq!(
            spec.env.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            Some("/tmp/claude-acct-1")
        );
    }
}
