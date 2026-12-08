use harpia_protocol::SubsystemStatus;

pub fn subsystem_status() -> SubsystemStatus {
    SubsystemStatus {
        name: "harpia-pty".to_owned(),
        ready: true,
        detail: "Native PTY engine crate wired (implementation in Milestone 2)".to_owned(),
    }
}
