//! Phase 10.3: Cross-Platform Computer Use Capabilities & Safety Guards
//! (blocks password managers with Unicode/bundle-ID normalization and dangerous OS
//! shortcuts regardless of modifier order, aliases, separators, or extra modifiers).

use std::collections::BTreeSet;

use harpia_protocol::{
    ComputerActionCheckParams, ComputerActionGuardResult, ComputerActionKind,
    ComputerUseCapabilities, ComputerUsePlatform,
};

/// Alphanumeric-collapsed password manager names and OS bundle IDs (ALWAYS blocked).
const BLOCKED_PASSWORD_MANAGERS: &[&str] = &[
    "1password",
    "onepassword",
    "agilebits",
    "bitwarden",
    "dashlane",
    "lastpass",
    "nordpass",
    "protonpass",
    "keepass",
    "keychainaccess",
    "applepasswords",
    "comapplepasswords",
    "gnomekeyring",
    "seahorse",
    "kwallet",
    "enpass",
    "roboform",
    "passbolt",
];

fn strip_invisible_and_combining(raw: &str) -> String {
    raw.chars()
        .filter(|&c| {
            !c.is_control()
                && !matches!(
                    c,
                    '\u{00AD}'
                        | '\u{0300}'..='\u{036F}'
                        | '\u{061C}'
                        | '\u{180E}'
                        | '\u{200B}'..='\u{200F}'
                        | '\u{202A}'..='\u{202E}'
                        | '\u{2060}'..='\u{206F}'
                        | '\u{FE00}'..='\u{FE0F}'
                        | '\u{FEFF}'
                        | '\u{E0000}'..='\u{E007F}'
                )
        })
        .collect()
}

fn fold_confusable_char(c: char) -> char {
    match c {
        '\u{FF10}'..='\u{FF19}' => char::from_u32((c as u32) - 0xFF10 + ('0' as u32)).unwrap_or(c),
        '\u{FF21}'..='\u{FF3A}' => char::from_u32((c as u32) - 0xFF21 + ('A' as u32)).unwrap_or(c),
        '\u{FF41}'..='\u{FF5A}' => char::from_u32((c as u32) - 0xFF41 + ('a' as u32)).unwrap_or(c),
        '\u{0410}' | '\u{0430}' | '\u{0391}' | '\u{03B1}' => 'a',
        '\u{0412}' | '\u{0392}' => 'b',
        '\u{0421}' | '\u{0441}' | '\u{03F2}' => 'c',
        '\u{0415}' | '\u{0435}' | '\u{0395}' | '\u{03B5}' => 'e',
        '\u{041D}' | '\u{0397}' => 'h',
        '\u{0406}' | '\u{0456}' | '\u{0399}' | '\u{03B9}' => 'i',
        '\u{0408}' | '\u{0458}' => 'j',
        '\u{041A}' | '\u{043A}' | '\u{039A}' | '\u{03BA}' => 'k',
        '\u{041C}' | '\u{039C}' => 'm',
        '\u{041E}' | '\u{043E}' | '\u{039F}' | '\u{03BF}' => 'o',
        '\u{0420}' | '\u{0440}' | '\u{03A1}' | '\u{03C1}' => 'p',
        '\u{0405}' | '\u{0455}' => 's',
        '\u{0422}' | '\u{03A4}' => 't',
        '\u{0425}' | '\u{0445}' | '\u{03A7}' | '\u{03C7}' => 'x',
        '\u{0423}' | '\u{0443}' | '\u{03A5}' | '\u{03C5}' => 'y',
        other => other,
    }
}

fn collapse_alnum_lower(raw: &str) -> String {
    strip_invisible_and_combining(raw)
        .chars()
        .map(fold_confusable_char)
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn canonicalize_key_token(tok: &str) -> String {
    match tok {
        "cmd" | "command" | "meta" | "super" | "win" | "windows" | "gui" => "meta".to_owned(),
        "ctrl" | "control" => "ctrl".to_owned(),
        "alt" | "opt" | "option" => "alt".to_owned(),
        "shift" => "shift".to_owned(),
        "escape" | "esc" => "esc".to_owned(),
        "delete" | "del" => "del".to_owned(),
        other => other.to_owned(),
    }
}

/// Parses a hotkey string (splitting on `+`, `-`, whitespace) into canonical `(modifiers, keys)`.
fn parse_canonical_hotkey(raw: &str) -> (BTreeSet<String>, BTreeSet<String>) {
    let cleaned = strip_invisible_and_combining(raw).to_ascii_lowercase();
    let mut mods = BTreeSet::new();
    let mut keys = BTreeSet::new();
    for part in cleaned.split(|c: char| c == '+' || c == '-' || c.is_whitespace()) {
        if part.is_empty() {
            continue;
        }
        let canon = canonicalize_key_token(part);
        if matches!(canon.as_str(), "meta" | "ctrl" | "alt" | "shift") {
            mods.insert(canon);
        } else {
            keys.insert(canon);
        }
    }
    (mods, keys)
}

fn matches_dangerous_chord(
    mods: &BTreeSet<String>,
    keys: &BTreeSet<String>,
) -> Option<&'static str> {
    // Each entry: (required_key, required_modifiers, label)
    // Blocked whenever required_key is pressed AND all required_modifiers are held (even with extra modifiers).
    const CHORDS: &[(&str, &[&str], &str)] = &[
        ("q", &["meta"], "meta+q"),
        ("q", &["ctrl", "shift"], "ctrl+shift+q"),
        ("f4", &["alt"], "alt+f4"),
        ("del", &["ctrl", "alt"], "ctrl+alt+del"),
        ("esc", &["meta", "alt"], "meta+alt+esc"),
        ("l", &["meta"], "meta+l"),
        ("sysrq", &["alt"], "alt+sysrq"),
    ];
    for &(req_key, req_mods, label) in CHORDS {
        if keys.contains(req_key) && req_mods.iter().all(|&m| mods.contains(m)) {
            return Some(label);
        }
    }
    None
}

pub fn detect_computer_use_capabilities() -> ComputerUseCapabilities {
    #[cfg(target_os = "macos")]
    {
        ComputerUseCapabilities {
            platform: ComputerUsePlatform::Macos,
            accessibility_backend: "AXUIElement".to_owned(),
            capture_backend: "ScreenCaptureKit".to_owned(),
            background_launch_default: true,
            password_manager_guard: true,
        }
    }
    #[cfg(target_os = "windows")]
    {
        ComputerUseCapabilities {
            platform: ComputerUsePlatform::Windows,
            accessibility_backend: "UIAutomation".to_owned(),
            capture_backend: "Win32-DXGI".to_owned(),
            background_launch_default: true,
            password_manager_guard: true,
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        ComputerUseCapabilities {
            platform: ComputerUsePlatform::Linux,
            accessibility_backend: "AT-SPI-2.0".to_owned(),
            capture_backend: "Wayland-X11".to_owned(),
            background_launch_default: true,
            password_manager_guard: true,
        }
    }
}

/// Evaluates Computer Use safety guards:
/// - ALWAYS blocks interacting with password managers (immune to zero-width chars, punctuation, bundle IDs)
/// - Blocks dangerous OS shortcuts regardless of modifier order, aliases, separators, or extra modifiers
///   unless `allow_dangerous_shortcuts == Some(true)`; fails closed on empty/missing hotkey.
pub fn evaluate_computer_action_guard(
    params: &ComputerActionCheckParams,
) -> ComputerActionGuardResult {
    if let Some(ref app) = params.target_app {
        let collapsed = collapse_alnum_lower(app);
        for pm in BLOCKED_PASSWORD_MANAGERS {
            if collapsed.contains(pm) {
                return ComputerActionGuardResult {
                    allowed: false,
                    rule_id: "computer_use_password_manager_blocked".to_owned(),
                    reason: format!(
                        "computer-use interaction with password manager '{pm}' is blocked"
                    ),
                };
            }
        }
    }

    if params.action == ComputerActionKind::Hotkey {
        let Some(ref hk) = params.hotkey else {
            return ComputerActionGuardResult {
                allowed: false,
                rule_id: "computer_use_missing_hotkey".to_owned(),
                reason: "hotkey action requires a non-empty hotkey".to_owned(),
            };
        };
        let (mods, keys) = parse_canonical_hotkey(hk);
        if mods.is_empty() && keys.is_empty() {
            return ComputerActionGuardResult {
                allowed: false,
                rule_id: "computer_use_missing_hotkey".to_owned(),
                reason: "hotkey action requires a non-empty hotkey".to_owned(),
            };
        }
        if let Some(label) = matches_dangerous_chord(&mods, &keys)
            && !params.allow_dangerous_shortcuts.unwrap_or(false)
        {
            return ComputerActionGuardResult {
                allowed: false,
                rule_id: "computer_use_dangerous_shortcut".to_owned(),
                reason: format!(
                    "dangerous OS shortcut '{label}' blocked unless explicitly allowed"
                ),
            };
        }
    }

    ComputerActionGuardResult {
        allowed: true,
        rule_id: "allow".to_owned(),
        reason: "computer-use action permitted by safety guard".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computer_use_guard_blocks_obfuscated_password_managers_and_reordered_hotkeys() {
        for app in [
            "1Pass\u{200B}word",
            "Bit\u{00AD}warden",
            "Proton-Pass",
            "com.apple.keychainaccess",
            "com.apple.Passwords",
            "com.agilebits.onepassword7",
        ] {
            let res = evaluate_computer_action_guard(&ComputerActionCheckParams {
                action: ComputerActionKind::Click,
                target_app: Some(app.to_owned()),
                hotkey: None,
                allow_dangerous_shortcuts: Some(true),
            });
            assert!(!res.allowed, "expected password manager '{app}' blocked");
        }

        // Reordered, extra-modifier, alias, and hyphen-separated dangerous hotkeys ALL blocked!
        for hk in [
            "F4+Alt",
            "Alt+Shift+F4",
            "Alt-F4",
            "Meta+Q",
            "Command+Opt+Escape",
            "Control+Alt+Delete",
            "L+Win",
        ] {
            let blocked = evaluate_computer_action_guard(&ComputerActionCheckParams {
                action: ComputerActionKind::Hotkey,
                target_app: Some("Firefox".to_owned()),
                hotkey: Some(hk.to_owned()),
                allow_dangerous_shortcuts: None,
            });
            assert!(!blocked.allowed, "expected hotkey '{hk}' blocked");
        }

        // Missing hotkey fails closed
        assert!(
            !evaluate_computer_action_guard(&ComputerActionCheckParams {
                action: ComputerActionKind::Hotkey,
                target_app: Some("Firefox".to_owned()),
                hotkey: None,
                allow_dangerous_shortcuts: None,
            })
            .allowed
        );

        // Explicit opt-in allows dangerous hotkey
        let allowed = evaluate_computer_action_guard(&ComputerActionCheckParams {
            action: ComputerActionKind::Hotkey,
            target_app: Some("Firefox".to_owned()),
            hotkey: Some("F4+Alt".to_owned()),
            allow_dangerous_shortcuts: Some(true),
        });
        assert!(allowed.allowed);
    }
}
