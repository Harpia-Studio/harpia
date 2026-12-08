use thiserror::Error;

/// Magic byte identifying Harpia multiplexed binary frames (`'h'`).
pub const BINARY_MAGIC: u8 = 0x68;
pub const BINARY_VERSION: u8 = 1;
pub const BINARY_HEADER_LEN: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum BinaryOpcode {
    Data = 1,
    Close = 2,
}

impl TryFrom<u8> for BinaryOpcode {
    type Error = BinaryError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            1 => Ok(Self::Data),
            2 => Ok(Self::Close),
            other => Err(BinaryError::InvalidOpcode(other)),
        }
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum BinaryError {
    #[error("binary frame too short: expected at least {BINARY_HEADER_LEN} bytes, got {0}")]
    TooShort(usize),
    #[error("invalid binary frame magic: expected 0x{BINARY_MAGIC:02x}, got 0x{0:02x}")]
    InvalidMagic(u8),
    #[error("unsupported binary frame version: expected {BINARY_VERSION}, got {0}")]
    UnsupportedVersion(u8),
    #[error("invalid binary frame opcode: {0}")]
    InvalidOpcode(u8),
    #[error("non-zero reserved binary frame flags byte: 0x{0:02x}")]
    InvalidFlags(u8),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryFrame {
    pub opcode: BinaryOpcode,
    pub channel_id: u32,
    pub payload: Vec<u8>,
}

impl BinaryFrame {
    pub fn data(channel_id: u32, payload: impl Into<Vec<u8>>) -> Self {
        Self {
            opcode: BinaryOpcode::Data,
            channel_id,
            payload: payload.into(),
        }
    }

    pub fn close(channel_id: u32) -> Self {
        Self {
            opcode: BinaryOpcode::Close,
            channel_id,
            payload: Vec::new(),
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(BINARY_HEADER_LEN + self.payload.len());
        out.push(BINARY_MAGIC);
        out.push(BINARY_VERSION);
        out.push(self.opcode as u8);
        out.push(0);
        out.extend_from_slice(&self.channel_id.to_be_bytes());
        out.extend_from_slice(&self.payload);
        out
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, BinaryError> {
        if bytes.len() < BINARY_HEADER_LEN {
            return Err(BinaryError::TooShort(bytes.len()));
        }
        if bytes[0] != BINARY_MAGIC {
            return Err(BinaryError::InvalidMagic(bytes[0]));
        }
        if bytes[1] != BINARY_VERSION {
            return Err(BinaryError::UnsupportedVersion(bytes[1]));
        }
        let opcode = BinaryOpcode::try_from(bytes[2])?;
        if bytes[3] != 0 {
            return Err(BinaryError::InvalidFlags(bytes[3]));
        }
        let channel_id = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        Ok(Self {
            opcode,
            channel_id,
            payload: bytes[BINARY_HEADER_LEN..].to_vec(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_data_and_close_frames_with_golden_wire_bytes() {
        // Golden wire vector shared with packages/protocol/src/binary.test.ts:
        // magic=0x68, version=1, opcode=Data(1), flags=0, channel_id=0x01020304, payload="hi"
        let golden: [u8; 10] = [0x68, 0x01, 0x01, 0x00, 0x01, 0x02, 0x03, 0x04, b'h', b'i'];
        let frame = BinaryFrame::data(0x0102_0304, b"hi".to_vec());
        assert_eq!(frame.encode(), golden);
        assert_eq!(BinaryFrame::decode(&golden), Ok(frame));

        let max_frame = BinaryFrame::data(u32::MAX, Vec::new());
        assert_eq!(BinaryFrame::decode(&max_frame.encode()), Ok(max_frame));

        let close = BinaryFrame::close(0);
        assert_eq!(BinaryFrame::decode(&close.encode()), Ok(close));
    }

    #[test]
    fn rejects_invalid_headers_including_nonzero_flags() {
        assert_eq!(
            BinaryFrame::decode(&[0x68, 1, 1]),
            Err(BinaryError::TooShort(3))
        );
        assert_eq!(
            BinaryFrame::decode(&[0x00, 1, 1, 0, 0, 0, 0, 1]),
            Err(BinaryError::InvalidMagic(0x00))
        );
        assert_eq!(
            BinaryFrame::decode(&[BINARY_MAGIC, 9, 1, 0, 0, 0, 0, 1]),
            Err(BinaryError::UnsupportedVersion(9))
        );
        assert_eq!(
            BinaryFrame::decode(&[BINARY_MAGIC, 1, 99, 0, 0, 0, 0, 1]),
            Err(BinaryError::InvalidOpcode(99))
        );
        assert_eq!(
            BinaryFrame::decode(&[BINARY_MAGIC, 1, 1, 0x01, 0, 0, 0, 1]),
            Err(BinaryError::InvalidFlags(0x01))
        );
    }
}
