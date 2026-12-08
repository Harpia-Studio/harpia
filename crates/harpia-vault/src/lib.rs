use harpia_protocol::SubsystemStatus;

pub fn subsystem_status() -> SubsystemStatus {
    SubsystemStatus {
        name: "harpia-vault".to_owned(),
        ready: true,
        detail: "Security vault & OS shield crate wired (implementation in Milestone 5)".to_owned(),
    }
}
