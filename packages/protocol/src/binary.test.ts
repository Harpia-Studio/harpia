import { describe, expect, it } from "vitest";
import {
  BINARY_HEADER_LEN,
  BINARY_MAGIC,
  BINARY_VERSION,
  BinaryOpcode,
  MAX_CHANNEL_ID,
  decodeBinaryFrame,
  encodeBinaryFrame,
} from "./binary";

describe("BinaryFrame 8-byte multiplexed codec", () => {
  it("matches Rust big-endian golden wire bytes exactly", () => {
    // Shared golden vector with crates/harpia-protocol/src/binary.rs:
    // magic=0x68, version=1, opcode=Data(1), flags=0, channelId=0x01020304, payload="hi"
    const golden = new Uint8Array([0x68, 0x01, 0x01, 0x00, 0x01, 0x02, 0x03, 0x04, 0x68, 0x69]);
    const encoded = encodeBinaryFrame({
      opcode: BinaryOpcode.Data,
      channelId: 0x0102_0304,
      payload: new TextEncoder().encode("hi"),
    });
    expect(Array.from(encoded)).toEqual(Array.from(golden));

    const decoded = decodeBinaryFrame(golden);
    expect(decoded.opcode).toBe(BinaryOpcode.Data);
    expect(decoded.channelId).toBe(0x0102_0304);
    expect(new TextDecoder().decode(decoded.payload)).toBe("hi");
  });

  it("handles boundary channelIds, Close opcode, empty payload, and non-zero byteOffset views", () => {
    for (const channelId of [0, MAX_CHANNEL_ID]) {
      const encoded = encodeBinaryFrame({
        opcode: BinaryOpcode.Close,
        channelId,
        payload: new Uint8Array(0),
      });
      expect(encoded.byteLength).toBe(BINARY_HEADER_LEN);

      // Wrap in a larger buffer with non-zero byteOffset to catch DataView offset bugs
      const padded = new Uint8Array(encoded.byteLength + 4);
      padded.set(encoded, 3);
      const view = padded.subarray(3, 3 + encoded.byteLength);
      const decoded = decodeBinaryFrame(view);
      expect(decoded.opcode).toBe(BinaryOpcode.Close);
      expect(decoded.channelId).toBe(channelId);
      expect(decoded.payload.byteLength).toBe(0);
    }
  });

  it("rejects out-of-range channelIds and invalid opcodes on encode", () => {
    for (const badId of [-1, MAX_CHANNEL_ID + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        encodeBinaryFrame({
          opcode: BinaryOpcode.Data,
          channelId: badId,
          payload: new Uint8Array(),
        })
      ).toThrow(RangeError);
    }

    expect(() =>
      encodeBinaryFrame({
        opcode: 99 as BinaryOpcode,
        channelId: 1,
        payload: new Uint8Array(),
      })
    ).toThrow(RangeError);
  });

  it("rejects malformed headers including truncated inputs and non-zero reserved flags byte", () => {
    expect(() => decodeBinaryFrame(new Uint8Array(0))).toThrow(/too short/);
    expect(() => decodeBinaryFrame(new Uint8Array(7))).toThrow(/too short/);
    expect(() =>
      decodeBinaryFrame(new Uint8Array([0x00, 1, 1, 0, 0, 0, 0, 1]))
    ).toThrow(/magic/);
    expect(() =>
      decodeBinaryFrame(new Uint8Array([BINARY_MAGIC, 9, 1, 0, 0, 0, 0, 1]))
    ).toThrow(/version/);
    expect(() =>
      decodeBinaryFrame(new Uint8Array([BINARY_MAGIC, 1, 99, 0, 0, 0, 0, 1]))
    ).toThrow(/opcode/);
    expect(() =>
      decodeBinaryFrame(new Uint8Array([BINARY_MAGIC, 1, 1, 0x01, 0, 0, 0, 1]))
    ).toThrow(/flags/);
  });
});
