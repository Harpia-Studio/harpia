pub mod daemon;
pub mod handover;
pub mod process_inspect;
pub mod session;
pub mod shell;
pub mod vt;
pub mod wire;

use harpia_protocol::SubsystemStatus;

pub use session::{FIRST_PTY_CHANNEL_ID, PtyError, PtyManager, PtyStreamEvent};
pub use shell::{ShellConfigError, ensure_shell_integration_script, import_terminal_theme};

pub fn subsystem_status() -> SubsystemStatus {
    SubsystemStatus {
        name: "harpia-pty".to_owned(),
        ready: true,
        detail:
            "Native PTY engine, pty-bridge-v1, handover hub, VT/OSC scanner & port discovery active"
                .to_owned(),
    }
}
