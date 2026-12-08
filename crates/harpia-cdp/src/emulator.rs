//! Phase 10.2: Unified Mobile Emulator Bridge (Android & iOS) with per-worktree
//! exclusive start leases, ownership-checked release, and strict device-serial validation.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::{AcquireEmulatorLeaseParams, EmulatorLeaseRecord, EmulatorSessionState};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum EmulatorError {
    #[error("invalid argument: {0}")]
    InvalidArg(String),
    #[error("device lease conflict: {0}")]
    LeaseConflict(String),
    #[error("lock poisoned")]
    LockPoisoned,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Validates Android ADB serial (`emulator-5554`) or iOS UDID against CLI option/shell injection
/// and path traversal (`.` / `..` / leading punctuation).
pub fn validate_device_serial(raw: &str) -> Result<String, EmulatorError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || trimmed
            .chars()
            .next()
            .is_none_or(|c| !c.is_ascii_alphanumeric())
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
    {
        return Err(EmulatorError::InvalidArg(format!(
            "invalid emulator device serial '{raw}'"
        )));
    }
    Ok(trimmed.to_owned())
}

pub struct EmulatorBridge {
    leases_by_device: Mutex<HashMap<String, EmulatorLeaseRecord>>,
}

impl Default for EmulatorBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl EmulatorBridge {
    pub fn new() -> Self {
        Self {
            leases_by_device: Mutex::new(HashMap::new()),
        }
    }

    /// Acquires an exclusive lease on `device_serial` for `workspace_id`.
    /// Idempotent for the same `(workspace_id, platform)`; fails closed on cross-workspace
    /// or platform conflicts.
    pub fn acquire_lease(
        &self,
        params: AcquireEmulatorLeaseParams,
    ) -> Result<EmulatorLeaseRecord, EmulatorError> {
        let ws_id = params.workspace_id.trim().to_owned();
        if ws_id.is_empty() {
            return Err(EmulatorError::InvalidArg(
                "workspace_id cannot be empty".to_owned(),
            ));
        }
        let serial = validate_device_serial(&params.device_serial)?;
        let mut guard = self
            .leases_by_device
            .lock()
            .map_err(|_| EmulatorError::LockPoisoned)?;
        if let Some(existing) = guard.get(&serial) {
            if existing.workspace_id != ws_id {
                return Err(EmulatorError::LeaseConflict(format!(
                    "device '{serial}' is already leased by workspace '{}'",
                    existing.workspace_id
                )));
            }
            if existing.platform != params.platform {
                return Err(EmulatorError::LeaseConflict(format!(
                    "device '{serial}' is already leased with platform {:?}",
                    existing.platform
                )));
            }
            return Ok(existing.clone());
        }
        let lease = EmulatorLeaseRecord {
            lease_id: format!("emu-{}", uuid::Uuid::new_v4().simple()),
            workspace_id: ws_id,
            platform: params.platform,
            device_serial: serial.clone(),
            state: EmulatorSessionState::Running,
            acquired_at_ms: now_ms(),
        };
        guard.insert(serial, lease.clone());
        Ok(lease)
    }

    /// Releases an emulator lease ONLY if owned by `workspace_id` (prevents cross-workspace hijacking).
    pub fn release_lease(
        &self,
        device_serial: &str,
        workspace_id: &str,
    ) -> Result<bool, EmulatorError> {
        let ws_id = workspace_id.trim();
        if ws_id.is_empty() {
            return Err(EmulatorError::InvalidArg(
                "workspace_id cannot be empty".to_owned(),
            ));
        }
        let serial = validate_device_serial(device_serial)?;
        let mut guard = self
            .leases_by_device
            .lock()
            .map_err(|_| EmulatorError::LockPoisoned)?;
        if let Some(existing) = guard.get(&serial)
            && existing.workspace_id != ws_id
        {
            return Err(EmulatorError::LeaseConflict(format!(
                "workspace '{ws_id}' cannot release device '{serial}' owned by '{}'",
                existing.workspace_id
            )));
        }
        Ok(guard.remove(&serial).is_some())
    }

    pub fn list_leases(&self) -> Result<Vec<EmulatorLeaseRecord>, EmulatorError> {
        let guard = self
            .leases_by_device
            .lock()
            .map_err(|_| EmulatorError::LockPoisoned)?;
        let mut out: Vec<EmulatorLeaseRecord> = guard.values().cloned().collect();
        out.sort_by(|a, b| a.device_serial.cmp(&b.device_serial));
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use harpia_protocol::EmulatorPlatform;

    #[test]
    fn emulator_leases_enforce_ownership_idempotency_and_serial_validation() {
        let bridge = EmulatorBridge::new();
        for bad in ["", ".", "..", "-s;rm -rf /", ":5555", "a..b"] {
            assert!(
                validate_device_serial(bad).is_err(),
                "expected rejected: {bad}"
            );
        }

        let l1 = bridge.acquire_lease(AcquireEmulatorLeaseParams {
            workspace_id: "ws-1".to_owned(),
            platform: EmulatorPlatform::Android,
            device_serial: "emulator-5554".to_owned(),
        });
        assert!(l1.is_ok());
        let Ok(l1) = l1 else { return };

        // Same workspace + same platform is idempotent (preserves lease_id)
        let l1_again = bridge.acquire_lease(AcquireEmulatorLeaseParams {
            workspace_id: "ws-1".to_owned(),
            platform: EmulatorPlatform::Android,
            device_serial: "emulator-5554".to_owned(),
        });
        assert!(l1_again.is_ok_and(|x| x.lease_id == l1.lease_id));

        // Same workspace + different platform fails closed
        assert!(
            bridge
                .acquire_lease(AcquireEmulatorLeaseParams {
                    workspace_id: "ws-1".to_owned(),
                    platform: EmulatorPlatform::Ios,
                    device_serial: "emulator-5554".to_owned(),
                })
                .is_err()
        );

        // Second workspace cannot steal or release ws-1's lease!
        assert!(
            bridge
                .acquire_lease(AcquireEmulatorLeaseParams {
                    workspace_id: "ws-2".to_owned(),
                    platform: EmulatorPlatform::Android,
                    device_serial: "emulator-5554".to_owned(),
                })
                .is_err()
        );
        assert!(bridge.release_lease("emulator-5554", "ws-2").is_err());

        // Owner ws-1 releases -> ws-2 can now acquire
        assert!(
            bridge
                .release_lease("emulator-5554", "ws-1")
                .unwrap_or(false)
        );
        assert!(
            bridge
                .acquire_lease(AcquireEmulatorLeaseParams {
                    workspace_id: "ws-2".to_owned(),
                    platform: EmulatorPlatform::Android,
                    device_serial: "emulator-5554".to_owned(),
                })
                .is_ok()
        );
    }
}
