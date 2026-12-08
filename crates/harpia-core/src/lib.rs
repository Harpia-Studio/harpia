use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    AppChannel, BinaryError, BinaryFrame, HostTarget, PROTOCOL_VERSION, PingParams, PingResult,
    RpcErrorCode, RpcRequest, RpcResponse, SubsystemStatus, SystemInfo,
};

#[derive(Debug, Clone)]
pub struct HarpiaRuntime {
    channel: AppChannel,
    instance_dir: PathBuf,
}

impl HarpiaRuntime {
    pub fn from_env() -> Self {
        let channel = AppChannel::from_env();
        let instance_dir = resolve_instance_dir(channel);
        Self {
            channel,
            instance_dir,
        }
    }

    pub fn new(channel: AppChannel, instance_dir: PathBuf) -> Self {
        Self {
            channel,
            instance_dir,
        }
    }

    pub fn channel(&self) -> AppChannel {
        self.channel
    }

    pub fn instance_dir(&self) -> &PathBuf {
        &self.instance_dir
    }

    pub fn system_info(&self) -> SystemInfo {
        let id = self.channel.identity();
        SystemInfo {
            app_name: id.product_name,
            app_version: env!("CARGO_PKG_VERSION").to_owned(),
            channel: self.channel,
            identifier: id.identifier,
            protocol_version: PROTOCOL_VERSION,
            instance_dir: self.instance_dir.display().to_string(),
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            pid: std::process::id(),
            subsystems: vec![
                SubsystemStatus {
                    name: "harpia-core".to_owned(),
                    ready: true,
                    detail: "Core runtime, RPC dispatcher & 3-channel isolation active".to_owned(),
                },
                harpia_pty::subsystem_status(),
                harpia_vault::subsystem_status(),
                harpia_cdp::subsystem_status(),
            ],
        }
    }

    pub fn handle_rpc(&self, req: RpcRequest) -> RpcResponse {
        if let Some(HostTarget::Remote { id }) = &req.target {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::HostUnavailable,
                format!("remote host '{id}' is not connected"),
            );
        }

        match req.method.as_str() {
            "system.ping" => self.handle_ping(req),
            "system.info" => match serde_json::to_value(self.system_info()) {
                Ok(val) => RpcResponse::success(req.id, val),
                Err(err) => RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InternalError,
                    format!("failed to serialize system.info: {err}"),
                ),
            },
            other => RpcResponse::failure(
                req.id,
                RpcErrorCode::MethodNotFound,
                format!("unknown RPC method '{other}'"),
            ),
        }
    }

    pub fn handle_binary_frame(&self, raw: &[u8]) -> Result<Vec<u8>, BinaryError> {
        let frame = BinaryFrame::decode(raw)?;
        Ok(frame.encode())
    }

    fn handle_ping(&self, req: RpcRequest) -> RpcResponse {
        let params: PingParams = if req.params.is_null() {
            PingParams { message: None }
        } else {
            match serde_json::from_value(req.params) {
                Ok(parsed) => parsed,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid system.ping params: {err}"),
                    );
                }
            }
        };

        let timestamp_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0);

        let result = PingResult {
            pong: true,
            echo: params.message.unwrap_or_else(|| "harpia".to_owned()),
            channel: self.channel,
            protocol_version: PROTOCOL_VERSION,
            server_timestamp_ms: timestamp_ms,
        };

        match serde_json::to_value(result) {
            Ok(val) => RpcResponse::success(req.id, val),
            Err(err) => RpcResponse::failure(
                req.id,
                RpcErrorCode::InternalError,
                format!("failed to serialize system.ping: {err}"),
            ),
        }
    }
}

pub fn resolve_instance_dir(channel: AppChannel) -> PathBuf {
    let dev_override = std::env::var("HARPIA_DEV_INSTANCE_DIR")
        .or_else(|_| std::env::var("HARPIA_INSTANCE_DIR"))
        .ok();
    let base = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    resolve_instance_dir_with(channel, dev_override.as_deref(), &base)
}

pub fn resolve_instance_dir_with(
    channel: AppChannel,
    dev_override: Option<&str>,
    base_data_dir: &std::path::Path,
) -> PathBuf {
    if channel == AppChannel::Dev
        && let Some(raw) = dev_override
    {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    base_data_dir.join(channel.identity().data_dir_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_ping_info_and_error_contracts() {
        let runtime = HarpiaRuntime::new(AppChannel::Dev, PathBuf::from("/tmp/harpia-test"));

        // Explicit message ping
        let ping = runtime.handle_rpc(RpcRequest {
            id: "1".to_owned(),
            method: "system.ping".to_owned(),
            params: serde_json::json!({ "message": "hello" }),
            target: None,
        });
        assert!(ping.ok);
        assert_eq!(ping.protocol_version, PROTOCOL_VERSION);
        let ping_parsed = ping
            .result
            .and_then(|v| serde_json::from_value::<PingResult>(v).ok());
        assert!(ping_parsed.is_some());
        if let Some(p) = ping_parsed {
            assert!(p.pong);
            assert_eq!(p.echo, "hello");
            assert_eq!(p.channel, AppChannel::Dev);
        }

        // Null params defaults echo to "harpia"
        let default_ping = runtime.handle_rpc(RpcRequest {
            id: "1b".to_owned(),
            method: "system.ping".to_owned(),
            params: serde_json::Value::Null,
            target: None,
        });
        assert!(default_ping.ok);
        let default_echo = default_ping
            .result
            .and_then(|v| serde_json::from_value::<PingResult>(v).ok())
            .map(|p| p.echo);
        assert_eq!(default_echo.as_deref(), Some("harpia"));

        // Invalid params returns InvalidParams
        let bad_ping = runtime.handle_rpc(RpcRequest {
            id: "1c".to_owned(),
            method: "system.ping".to_owned(),
            params: serde_json::json!({ "message": 12345 }),
            target: None,
        });
        assert!(!bad_ping.ok);
        assert_eq!(
            bad_ping.error.map(|e| e.code),
            Some(RpcErrorCode::InvalidParams)
        );

        // SystemInfo contains expected metadata and all 4 linked subsystems
        let info = runtime.handle_rpc(RpcRequest {
            id: "2".to_owned(),
            method: "system.info".to_owned(),
            params: serde_json::Value::Null,
            target: Some(HostTarget::Local),
        });
        assert!(info.ok);
        let info_parsed = info
            .result
            .and_then(|v| serde_json::from_value::<SystemInfo>(v).ok());
        assert!(info_parsed.is_some());
        if let Some(s) = info_parsed {
            assert_eq!(s.channel, AppChannel::Dev);
            assert_eq!(s.identifier, "dev.getharpia.dev");
            assert_eq!(s.instance_dir, "/tmp/harpia-test");
            assert_eq!(s.subsystems.len(), 4);
        }

        // Unknown method returns MethodNotFound
        let unknown = runtime.handle_rpc(RpcRequest {
            id: "2b".to_owned(),
            method: "does.not.exist".to_owned(),
            params: serde_json::Value::Null,
            target: None,
        });
        assert!(!unknown.ok);
        assert_eq!(
            unknown.error.map(|e| e.code),
            Some(RpcErrorCode::MethodNotFound)
        );

        // Remote target fails closed
        let remote = runtime.handle_rpc(RpcRequest {
            id: "3".to_owned(),
            method: "system.info".to_owned(),
            params: serde_json::Value::Null,
            target: Some(HostTarget::Remote {
                id: "box-1".to_owned(),
            }),
        });
        assert!(!remote.ok);
        assert_eq!(
            remote.error.map(|e| e.code),
            Some(RpcErrorCode::HostUnavailable)
        );
    }

    #[test]
    fn binary_frame_handler_echoes_valid_and_rejects_corrupt() {
        let runtime = HarpiaRuntime::new(AppChannel::Preview, PathBuf::from("/tmp/harpia-pre"));
        let frame = BinaryFrame::data(7, b"ping-bytes".to_vec()).encode();
        assert_eq!(runtime.handle_binary_frame(&frame), Ok(frame));
        assert_eq!(
            runtime.handle_binary_frame(&[0x00, 1, 1, 0, 0, 0, 0, 1]),
            Err(BinaryError::InvalidMagic(0x00))
        );
    }

    #[test]
    fn dev_instance_override_never_leaks_into_prod_or_preview() {
        let base = std::path::Path::new("/data");
        assert_eq!(
            resolve_instance_dir_with(AppChannel::Dev, Some("/tmp/wt-abc"), base),
            PathBuf::from("/tmp/wt-abc")
        );
        assert_eq!(
            resolve_instance_dir_with(AppChannel::Prod, Some("/tmp/wt-abc"), base),
            PathBuf::from("/data/harpia")
        );
        assert_eq!(
            resolve_instance_dir_with(AppChannel::Preview, Some("/tmp/wt-abc"), base),
            PathBuf::from("/data/harpia-preview")
        );
    }
}
