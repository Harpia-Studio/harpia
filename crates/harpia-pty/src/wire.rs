use std::io::{self, Read, Write};

use thiserror::Error;

pub const PTY_BRIDGE_PROTOCOL: &str = "pty-bridge-v1";
pub const MAX_FRAME_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_PENDING_WRITE_BYTES: usize = 16 * 1024 * 1024;
pub const CONTROL_WRITE_HEADROOM_BYTES: usize = 4 * 1024;
pub const CONTROL_WRITE_MAX_LEN: usize = 4;
pub const MAX_RECONNECT_BUFFER_BYTES: usize = 4 * 1024 * 1024;

pub const KIND_CMD_JSON: u8 = 0x01;
pub const KIND_CMD_WRITE: u8 = 0x02;
pub const KIND_CMD_FENCED_WRITE: u8 = 0x03;
pub const KIND_EVT_JSON: u8 = 0x81;
pub const KIND_EVT_DATA: u8 = 0x82;

#[derive(Debug, Error)]
pub enum WireError {
    #[error("I/O error on pty-bridge-v1 wire: {0}")]
    Io(#[from] io::Error),
    #[error("frame payload length {0} exceeds 16 MiB cap")]
    PayloadTooLarge(usize),
    #[error("unknown pty-bridge-v1 frame kind 0x{0:02x}")]
    UnknownKind(u8),
    #[error("truncated frame payload (expected at least {expected} bytes, got {actual})")]
    TruncatedPayload { expected: usize, actual: usize },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeFrame {
    CmdJson(Vec<u8>),
    CmdWrite {
        pty_id: u32,
        data: Vec<u8>,
    },
    CmdFencedWrite {
        pty_id: u32,
        expected_fg_pgid: i32,
        data: Vec<u8>,
    },
    EvtJson(Vec<u8>),
    EvtData {
        pty_id: u32,
        fg_pgid: i32,
        data: Vec<u8>,
    },
}

impl BridgeFrame {
    pub fn encode(&self) -> Result<Vec<u8>, WireError> {
        let (kind, payload_len) = match self {
            Self::CmdJson(b) => (KIND_CMD_JSON, b.len()),
            Self::CmdWrite { data, .. } => (KIND_CMD_WRITE, 4usize.saturating_add(data.len())),
            Self::CmdFencedWrite { data, .. } => {
                (KIND_CMD_FENCED_WRITE, 8usize.saturating_add(data.len()))
            }
            Self::EvtJson(b) => (KIND_EVT_JSON, b.len()),
            Self::EvtData { data, .. } => (KIND_EVT_DATA, 8usize.saturating_add(data.len())),
        };
        if payload_len > MAX_FRAME_PAYLOAD_BYTES {
            return Err(WireError::PayloadTooLarge(payload_len));
        }

        let len_u32 =
            u32::try_from(payload_len).map_err(|_| WireError::PayloadTooLarge(payload_len))?;
        let mut out = Vec::with_capacity(5 + payload_len);
        out.extend_from_slice(&len_u32.to_be_bytes());
        out.push(kind);
        match self {
            Self::CmdJson(b) | Self::EvtJson(b) => out.extend_from_slice(b),
            Self::CmdWrite { pty_id, data } => {
                out.extend_from_slice(&pty_id.to_be_bytes());
                out.extend_from_slice(data);
            }
            Self::CmdFencedWrite {
                pty_id,
                expected_fg_pgid,
                data,
            } => {
                out.extend_from_slice(&pty_id.to_be_bytes());
                out.extend_from_slice(&expected_fg_pgid.to_be_bytes());
                out.extend_from_slice(data);
            }
            Self::EvtData {
                pty_id,
                fg_pgid,
                data,
            } => {
                out.extend_from_slice(&pty_id.to_be_bytes());
                out.extend_from_slice(&fg_pgid.to_be_bytes());
                out.extend_from_slice(data);
            }
        }
        Ok(out)
    }

    pub fn write_to<W: Write>(&self, writer: &mut W) -> Result<(), WireError> {
        let encoded = self.encode()?;
        writer.write_all(&encoded)?;
        writer.flush()?;
        Ok(())
    }

    pub fn read_from<R: Read>(reader: &mut R) -> Result<Self, WireError> {
        let mut header = [0u8; 5];
        reader.read_exact(&mut header)?;
        let len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        let kind = header[4];
        if len > MAX_FRAME_PAYLOAD_BYTES {
            return Err(WireError::PayloadTooLarge(len));
        }
        let mut payload = vec![0u8; len];
        reader.read_exact(&mut payload)?;

        match kind {
            KIND_CMD_JSON => Ok(Self::CmdJson(payload)),
            KIND_EVT_JSON => Ok(Self::EvtJson(payload)),
            KIND_CMD_WRITE => {
                if payload.len() < 4 {
                    return Err(WireError::TruncatedPayload {
                        expected: 4,
                        actual: payload.len(),
                    });
                }
                let pty_id = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
                Ok(Self::CmdWrite {
                    pty_id,
                    data: payload[4..].to_vec(),
                })
            }
            KIND_CMD_FENCED_WRITE => {
                if payload.len() < 8 {
                    return Err(WireError::TruncatedPayload {
                        expected: 8,
                        actual: payload.len(),
                    });
                }
                let pty_id = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
                let expected_fg_pgid =
                    i32::from_be_bytes([payload[4], payload[5], payload[6], payload[7]]);
                Ok(Self::CmdFencedWrite {
                    pty_id,
                    expected_fg_pgid,
                    data: payload[8..].to_vec(),
                })
            }
            KIND_EVT_DATA => {
                if payload.len() < 8 {
                    return Err(WireError::TruncatedPayload {
                        expected: 8,
                        actual: payload.len(),
                    });
                }
                let pty_id = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
                let fg_pgid = i32::from_be_bytes([payload[4], payload[5], payload[6], payload[7]]);
                Ok(Self::EvtData {
                    pty_id,
                    fg_pgid,
                    data: payload[8..].to_vec(),
                })
            }
            other => Err(WireError::UnknownKind(other)),
        }
    }
}

/// Constant-time byte comparison for bearer token verification without length early-return.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let max_len = a.len().max(b.len());
    let mut diff = if a.len() == b.len() { 0u8 } else { 1u8 };
    for i in 0..max_len {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_all_bridge_frame_kinds_and_rejects_oversized() {
        let frames = vec![
            BridgeFrame::CmdJson(br#"{"op":"ping"}"#.to_vec()),
            BridgeFrame::CmdWrite {
                pty_id: 42,
                data: b"ls -la\n".to_vec(),
            },
            BridgeFrame::CmdFencedWrite {
                pty_id: 42,
                expected_fg_pgid: 9001,
                data: b"\x03".to_vec(),
            },
            BridgeFrame::EvtJson(br#"{"ok":true}"#.to_vec()),
            BridgeFrame::EvtData {
                pty_id: 7,
                fg_pgid: 1234,
                data: b"hello\r\n".to_vec(),
            },
        ];

        for frame in frames {
            let encoded = frame.encode();
            assert!(encoded.is_ok());
            if let Ok(bytes) = encoded {
                let mut cursor = io::Cursor::new(bytes);
                let decoded = BridgeFrame::read_from(&mut cursor);
                assert_eq!(decoded.ok(), Some(frame));
            }
        }

        // Oversized length rejected before allocating
        let bad_len =
            (u32::try_from(MAX_FRAME_PAYLOAD_BYTES + 1).unwrap_or(u32::MAX)).to_be_bytes();
        let mut bad = Vec::from(bad_len);
        bad.push(KIND_CMD_JSON);
        let mut cursor = io::Cursor::new(bad);
        assert!(matches!(
            BridgeFrame::read_from(&mut cursor),
            Err(WireError::PayloadTooLarge(_))
        ));

        assert!(constant_time_eq(b"secret-token-1234", b"secret-token-1234"));
        assert!(!constant_time_eq(
            b"secret-token-1234",
            b"secret-token-1235"
        ));
        assert!(!constant_time_eq(b"short", b"longer"));
    }
}
