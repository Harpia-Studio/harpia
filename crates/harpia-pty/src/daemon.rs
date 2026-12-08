use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::sync::Arc;
#[cfg(unix)]
use std::time::Duration;

#[cfg(unix)]
use serde::{Deserialize, Serialize};
use thiserror::Error;
#[cfg(unix)]
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[cfg(unix)]
use crate::session::PtyManager;
#[cfg(unix)]
use crate::wire::{BridgeFrame, MAX_FRAME_PAYLOAD_BYTES, PTY_BRIDGE_PROTOCOL, constant_time_eq};
use crate::wire::{KIND_CMD_JSON, KIND_CMD_WRITE, KIND_EVT_JSON};

const MIN_TOKEN_LEN: usize = 16;
#[cfg(unix)]
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Error)]
pub enum DaemonError {
    #[error("daemon token must be at least {MIN_TOKEN_LEN} bytes")]
    TokenTooShort,
    #[error("daemon socket '{0}' is already live")]
    SocketAlreadyLive(PathBuf),
    #[error("daemon I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("daemon authentication failed")]
    Unauthorized,
}

#[cfg(unix)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonCommand {
    id: Option<u64>,
    op: String,
    token: Option<String>,
}

#[cfg(unix)]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DaemonReply {
    id: Option<u64>,
    ok: bool,
    protocol: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sessions: Option<Vec<harpia_protocol::TerminalSessionInfo>>,
}

/// Persistent Unix Domain Socket PTY daemon (`0o600`, `peer_cred` EUID verification,
/// constant-time bearer token auth, and liveness-checked socket ownership).
#[cfg(unix)]
pub async fn start_unix_daemon(
    socket_path: PathBuf,
    token: String,
    manager: Arc<PtyManager>,
) -> Result<tokio::task::JoinHandle<()>, DaemonError> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use tokio::net::{UnixListener, UnixStream};

    if token.len() < MIN_TOKEN_LEN {
        return Err(DaemonError::TokenTooShort);
    }
    if let Some(parent) = socket_path.parent() {
        std::fs::create_dir_all(parent)?;
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))?;
    }

    // Exclusive lockfile serializes concurrent daemon startup and eliminates socket overwrite TOCTOU.
    let lock_path = socket_path.with_extension("lock");
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)?;
    if lock_file.try_lock().is_err() {
        return Err(DaemonError::SocketAlreadyLive(socket_path));
    }

    if socket_path.exists() && UnixStream::connect(&socket_path).await.is_ok() {
        return Err(DaemonError::SocketAlreadyLive(socket_path));
    }

    let short_tag = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let staging_path = socket_path.with_extension(format!("s{short_tag}"));
    let listener = UnixListener::bind(&staging_path)?;
    std::fs::set_permissions(&staging_path, std::fs::Permissions::from_mode(0o600))?;
    // Capture our real effective UID portably (works on Linux, macOS, and BSDs without /proc).
    let owner_uid = std::fs::metadata(&staging_path)?.uid();
    if let Err(err) = std::fs::rename(&staging_path, &socket_path) {
        let _ = std::fs::remove_file(&staging_path);
        return Err(DaemonError::Io(err));
    }
    let expected_token = Arc::new(token.into_bytes());

    let handle = tokio::spawn(async move {
        let _held_lock = lock_file;
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let mgr = Arc::clone(&manager);
            let tok = Arc::clone(&expected_token);
            tokio::spawn(async move {
                let Ok(cred) = stream.peer_cred() else {
                    return;
                };
                if cred.uid() != owner_uid {
                    return;
                }

                // Require authenticated Hello within HELLO_TIMEOUT.
                let hello =
                    tokio::time::timeout(HELLO_TIMEOUT, read_async_frame(&mut stream)).await;
                let Ok(Ok(BridgeFrame::CmdJson(raw_hello))) = hello else {
                    return;
                };
                let Ok(cmd) = serde_json::from_slice::<DaemonCommand>(&raw_hello) else {
                    return;
                };
                let provided = cmd.token.as_deref().unwrap_or("").as_bytes();
                if cmd.op != "hello" || !constant_time_eq(provided, &tok) {
                    let reply = DaemonReply {
                        id: cmd.id,
                        ok: false,
                        protocol: PTY_BRIDGE_PROTOCOL,
                        error: Some("unauthorized".to_owned()),
                        sessions: None,
                    };
                    if let Ok(bytes) = serde_json::to_vec(&reply) {
                        let _ = write_async_frame(&mut stream, &BridgeFrame::EvtJson(bytes)).await;
                    }
                    return;
                }

                let ok_reply = DaemonReply {
                    id: cmd.id,
                    ok: true,
                    protocol: PTY_BRIDGE_PROTOCOL,
                    error: None,
                    sessions: mgr.list().ok(),
                };
                if let Ok(bytes) = serde_json::to_vec(&ok_reply)
                    && write_async_frame(&mut stream, &BridgeFrame::EvtJson(bytes))
                        .await
                        .is_err()
                {
                    return;
                }

                while let Ok(frame) = read_async_frame(&mut stream).await {
                    match frame {
                        BridgeFrame::CmdJson(raw) => {
                            let Ok(c) = serde_json::from_slice::<DaemonCommand>(&raw) else {
                                break;
                            };
                            let reply = match c.op.as_str() {
                                "ping" | "list" => DaemonReply {
                                    id: c.id,
                                    ok: true,
                                    protocol: PTY_BRIDGE_PROTOCOL,
                                    error: None,
                                    sessions: mgr.list().ok(),
                                },
                                other => DaemonReply {
                                    id: c.id,
                                    ok: false,
                                    protocol: PTY_BRIDGE_PROTOCOL,
                                    error: Some(format!("unknown daemon op '{other}'")),
                                    sessions: None,
                                },
                            };
                            if let Ok(bytes) = serde_json::to_vec(&reply)
                                && write_async_frame(&mut stream, &BridgeFrame::EvtJson(bytes))
                                    .await
                                    .is_err()
                            {
                                break;
                            }
                        }
                        BridgeFrame::CmdWrite { pty_id, data } => {
                            if let Some(id) = mgr.lookup_id_by_pty_id(pty_id) {
                                let _ = mgr.write(&id, &data, None);
                            }
                        }
                        BridgeFrame::CmdFencedWrite {
                            pty_id,
                            expected_fg_pgid,
                            data,
                        } => {
                            if let Some(id) = mgr.lookup_id_by_pty_id(pty_id) {
                                let _ = mgr.write(&id, &data, Some(expected_fg_pgid));
                            }
                        }
                        _ => {}
                    }
                }
            });
        }
    });

    Ok(handle)
}

#[cfg(unix)]
async fn read_async_frame<R: AsyncReadExt + Unpin>(
    reader: &mut R,
) -> Result<BridgeFrame, DaemonError> {
    let mut header = [0u8; 5];
    reader.read_exact(&mut header).await?;
    let len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
    if len > MAX_FRAME_PAYLOAD_BYTES {
        return Err(DaemonError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "frame payload exceeds 16 MiB",
        )));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).await?;
    let mut full = Vec::with_capacity(5 + len);
    full.extend_from_slice(&header);
    full.extend_from_slice(&payload);
    let mut cursor = std::io::Cursor::new(full);
    BridgeFrame::read_from(&mut cursor).map_err(|e| {
        DaemonError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            e.to_string(),
        ))
    })
}

#[cfg(unix)]
async fn write_async_frame<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    frame: &BridgeFrame,
) -> Result<(), DaemonError> {
    let encoded = frame.encode().map_err(|e| {
        DaemonError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            e.to_string(),
        ))
    })?;
    writer.write_all(&encoded).await?;
    writer.flush().await?;
    Ok(())
}

/// Ensures a `0o600` bearer token file exists for the persistent PTY daemon.
pub fn ensure_daemon_token(token_path: &Path) -> Result<String, DaemonError> {
    if let Ok(meta) = std::fs::symlink_metadata(token_path)
        && meta.file_type().is_file()
    {
        #[cfg(unix)]
        let mode_ok = {
            use std::os::unix::fs::PermissionsExt;
            (meta.permissions().mode() & 0o077) == 0
        };
        #[cfg(not(unix))]
        let mode_ok = true;

        if mode_ok && let Ok(existing) = std::fs::read_to_string(token_path) {
            let trimmed = existing.trim().to_owned();
            if trimmed.len() >= MIN_TOKEN_LEN {
                return Ok(trimmed);
            }
        }
    }
    if let Some(parent) = token_path.parent() {
        std::fs::create_dir_all(parent)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))?;
        }
    }
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let tmp = token_path.with_extension(format!("tmp.{}", uuid::Uuid::new_v4().simple()));
        let mut f = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(token.as_bytes())?;
        f.sync_all()?;
        std::fs::rename(&tmp, token_path)?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(token_path, &token)?;
    }
    let _ = (KIND_CMD_JSON, KIND_CMD_WRITE, KIND_EVT_JSON);
    Ok(token)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::net::UnixStream;

    #[tokio::test]
    async fn unix_daemon_enforces_token_auth_and_rejects_live_socket_overwrite() {
        let dir = std::env::temp_dir().join(format!("harpia-daemon-{}", uuid::Uuid::new_v4()));
        let sock = dir.join("pty.sock");
        let tok_file = dir.join("pty.token");
        let token = ensure_daemon_token(&tok_file);
        assert!(token.is_ok());
        let Ok(token) = token else { return };

        let mgr = Arc::new(PtyManager::new(dir.clone()));
        let handle = start_unix_daemon(sock.clone(), token.clone(), Arc::clone(&mgr)).await;
        assert!(handle.is_ok());
        let Ok(handle) = handle else { return };

        // Starting a second daemon on the same live socket MUST fail closed
        assert!(matches!(
            start_unix_daemon(sock.clone(), token.clone(), Arc::clone(&mgr)).await,
            Err(DaemonError::SocketAlreadyLive(_))
        ));

        // Bad token rejected
        if let Ok(mut bad_stream) = UnixStream::connect(&sock).await {
            let bad_hello = BridgeFrame::CmdJson(
                br#"{"id":1,"op":"hello","token":"wrong-token-value-1234"}"#.to_vec(),
            );
            assert!(write_async_frame(&mut bad_stream, &bad_hello).await.is_ok());
            let reply = read_async_frame(&mut bad_stream).await;
            assert!(
                matches!(reply, Ok(BridgeFrame::EvtJson(b)) if String::from_utf8_lossy(&b).contains("\"ok\":false"))
            );
        }

        // Valid token succeeds
        if let Ok(mut ok_stream) = UnixStream::connect(&sock).await {
            let hello_json = serde_json::json!({ "id": 2, "op": "hello", "token": token });
            let ok_hello =
                BridgeFrame::CmdJson(serde_json::to_vec(&hello_json).unwrap_or_default());
            assert!(write_async_frame(&mut ok_stream, &ok_hello).await.is_ok());
            let reply = read_async_frame(&mut ok_stream).await;
            assert!(
                matches!(reply, Ok(BridgeFrame::EvtJson(b)) if String::from_utf8_lossy(&b).contains("\"ok\":true"))
            );
        }

        handle.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
