export const BINARY_MAGIC = 0x68;
export const BINARY_VERSION = 1;
export const BINARY_HEADER_LEN = 8;
export const MAX_CHANNEL_ID = 0xffff_ffff;

export enum BinaryOpcode {
  Data = 1,
  Close = 2,
}

export interface BinaryFrame {
  opcode: BinaryOpcode;
  channelId: number;
  payload: Uint8Array;
}

export function assertValidChannelId(channelId: number): void {
  if (!Number.isInteger(channelId) || channelId < 0 || channelId > MAX_CHANNEL_ID) {
    throw new RangeError(
      `invalid binary channelId ${String(channelId)}: must be an integer in 0..=${MAX_CHANNEL_ID}`
    );
  }
}

export function encodeBinaryFrame(frame: BinaryFrame): Uint8Array {
  assertValidChannelId(frame.channelId);
  if (frame.opcode !== BinaryOpcode.Data && frame.opcode !== BinaryOpcode.Close) {
    throw new RangeError(`invalid binary frame opcode: ${String(frame.opcode)}`);
  }
  const out = new Uint8Array(BINARY_HEADER_LEN + frame.payload.byteLength);
  const view = new DataView(out.buffer);
  out[0] = BINARY_MAGIC;
  out[1] = BINARY_VERSION;
  out[2] = frame.opcode;
  out[3] = 0;
  view.setUint32(4, frame.channelId, false);
  out.set(frame.payload, BINARY_HEADER_LEN);
  return out;
}

export function decodeBinaryFrame(bytes: Uint8Array): BinaryFrame {
  if (bytes.byteLength < BINARY_HEADER_LEN) {
    throw new Error(
      `binary frame too short: expected at least ${BINARY_HEADER_LEN} bytes, got ${bytes.byteLength}`
    );
  }
  if (bytes[0] !== BINARY_MAGIC) {
    throw new Error(`invalid binary frame magic: 0x${(bytes[0] ?? 0).toString(16)}`);
  }
  if (bytes[1] !== BINARY_VERSION) {
    throw new Error(`unsupported binary frame version: ${bytes[1]}`);
  }
  const opcodeRaw = bytes[2];
  if (opcodeRaw !== BinaryOpcode.Data && opcodeRaw !== BinaryOpcode.Close) {
    throw new Error(`invalid binary frame opcode: ${opcodeRaw}`);
  }
  if (bytes[3] !== 0) {
    throw new Error(`non-zero reserved binary frame flags byte: 0x${(bytes[3] ?? 0).toString(16)}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const channelId = view.getUint32(4, false);
  const payload = bytes.slice(BINARY_HEADER_LEN);
  return { opcode: opcodeRaw, channelId, payload };
}
