//! `harpia-cdp`: External Chromium CDP browser automation, Mobile Emulator bridge,
//! and Cross-Platform Computer Use safety guards.

pub mod browser;
pub mod computer_use;
pub mod emulator;

use harpia_protocol::SubsystemStatus;

use crate::browser::BrowserSessionManager;
use crate::emulator::EmulatorBridge;

pub struct AutomationUiManager {
    pub browser: BrowserSessionManager,
    pub emulator: EmulatorBridge,
}

impl Default for AutomationUiManager {
    fn default() -> Self {
        Self::new()
    }
}

impl AutomationUiManager {
    pub fn new() -> Self {
        Self {
            browser: BrowserSessionManager::new(),
            emulator: EmulatorBridge::new(),
        }
    }
}

pub fn subsystem_status() -> SubsystemStatus {
    let caps = computer_use::detect_computer_use_capabilities();
    let browsers = browser::detect_chromium_binaries().len();
    SubsystemStatus {
        name: "harpia-cdp".to_owned(),
        ready: true,
        detail: format!(
            "External Chromium CDP ({browsers} binary/ies), Mobile Emulator Bridge & Computer Use ({}) active",
            caps.accessibility_backend
        ),
    }
}
