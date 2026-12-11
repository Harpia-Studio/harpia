pub mod checkpoint;
pub mod daemon;
pub mod handover;
pub mod process_inspect;
pub mod proxy;
pub mod session;
pub mod shell;
pub mod vt;
pub mod wire;

use harpia_protocol::SubsystemStatus;

pub use checkpoint::{
    CheckpointError, ProviderRelaySpool, TerminalGridCheckpoint, build_systemd_cgroup_v2_args,
    decode_checkpoint, encode_checkpoint,
};
pub use proxy::{LocalhostWorktreeLabelProxy, ProxyError, WorktreeProxyRoute};
pub use session::{FIRST_PTY_CHANNEL_ID, PtyError, PtyExitEvent, PtyManager, PtyStreamEvent};
pub use shell::{
    ShellConfigError, ensure_shell_integration_script, ensure_zsh_zdotdir, import_terminal_theme,
    normalize_shell_name,
};

pub fn subsystem_status() -> SubsystemStatus {
    SubsystemStatus {
        name: "harpia-pty".to_owned(),
        ready: true,
        detail:
            "Native PTY engine, pty-bridge-v1, handover hub, VT/OSC scanner & port discovery active"
                .to_owned(),
    }
}
