use harpia_protocol::SubsystemStatus;

pub fn subsystem_status() -> SubsystemStatus {
    SubsystemStatus {
        name: "harpia-cdp".to_owned(),
        ready: true,
        detail: "External Chromium CDP crate wired (implementation in Milestone 10)".to_owned(),
    }
}
