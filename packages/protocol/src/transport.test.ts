import { afterEach, describe, expect, it, vi } from "vitest";
import { BinaryOpcode, encodeBinaryFrame } from "./binary";
import { HarpiaRpcError, WebSocketTransport } from "./transport";

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = "blob";
  readyState = FakeWebSocket.CONNECTING;
  sent: Array<string | Uint8Array> = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.closedWith = { code, reason };
    this.onclose?.({ code, reason });
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  receiveText(text: string): void {
    this.onmessage?.({ data: text });
  }

  receiveBinary(bytes: Uint8Array): void {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    this.onmessage?.({ data: copy.buffer });
  }
}

describe("WebSocketTransport state machine", () => {
  afterEach(() => {
    FakeWebSocket.instances = [];
    vi.unstubAllGlobals();
  });

  it("coalesces concurrent connects, multiplexes RPC + binary channels, and propagates HarpiaRpcError", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const transport = new WebSocketTransport("ws://127.0.0.1:4173/ws");

    // Two concurrent calls before open must share a single WebSocket (React StrictMode scenario)
    const p1 = transport.call<{ value: number }>("system.ping", { message: "a" });
    const p2 = transport.call("unknown.method", null);
    expect(FakeWebSocket.instances).toHaveLength(1);

    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    await Promise.resolve();

    expect(ws.sent).toHaveLength(2);
    const req1 = JSON.parse(ws.sent[0] as string) as { id: string };
    const req2 = JSON.parse(ws.sent[1] as string) as { id: string };

    // Reply out of order: req2 fails with METHOD_NOT_FOUND, req1 succeeds
    ws.receiveText(
      JSON.stringify({
        id: req2.id,
        ok: false,
        result: null,
        error: { code: "METHOD_NOT_FOUND", message: "unknown" },
        protocolVersion: 1,
      })
    );
    ws.receiveText(
      JSON.stringify({
        id: req1.id,
        ok: true,
        result: { value: 42 },
        error: null,
        protocolVersion: 1,
      })
    );

    await expect(p1).resolves.toEqual({ value: 42 });
    await expect(p2).rejects.toMatchObject({
      name: "HarpiaRpcError",
      code: "METHOD_NOT_FOUND",
    } satisfies Partial<HarpiaRpcError>);

    // Concurrent binary frames on two distinct channels resolve independently; Close rejects channel waiter
    const b1 = transport.echoBinaryFrame(10, new TextEncoder().encode("ten"));
    const b2 = transport.echoBinaryFrame(20, new TextEncoder().encode("twenty"));
    await Promise.resolve();

    ws.receiveBinary(
      encodeBinaryFrame({
        opcode: BinaryOpcode.Close,
        channelId: 20,
        payload: new Uint8Array(0),
      })
    );
    ws.receiveBinary(
      encodeBinaryFrame({
        opcode: BinaryOpcode.Data,
        channelId: 10,
        payload: new TextEncoder().encode("ten"),
      })
    );

    await expect(b2).rejects.toThrow(/closed by server/);
    const res1 = await b1;
    expect(res1.channelId).toBe(10);
    expect(new TextDecoder().decode(res1.payload)).toBe("ten");
  });

  it("rejects pending connect and prevents resurrection when close() is called while CONNECTING", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const transport = new WebSocketTransport("ws://127.0.0.1:4173/ws");

    const pending = transport.ping();
    const ws = FakeWebSocket.instances[0]!;
    transport.close();

    await expect(pending).rejects.toThrow(/closed/);
    expect(ws.closedWith?.code).toBe(1000);

    // Late onopen on superseded socket must immediately close it rather than resurrecting
    ws.closedWith = null;
    ws.open();
    expect((ws.closedWith as { code?: number } | null)?.code).toBe(1000);
  });

  it("delivers push events (exact + wildcard) and persistent binary channel subscriptions", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const transport = new WebSocketTransport("ws://127.0.0.1:4173/ws");

    const receivedExact: string[] = [];
    const receivedWildcard: number[] = [];
    const receivedBinary: string[] = [];

    const unsubExact = transport.subscribe("settings.changed", (evt) => {
      receivedExact.push(evt.topic);
    });
    const unsubWild = transport.subscribe("*", (evt) => {
      receivedWildcard.push(evt.seq);
    });
    const unsubBin = transport.subscribeBinary(101, (frame) => {
      receivedBinary.push(new TextDecoder().decode(frame.payload));
    });

    const ws = FakeWebSocket.instances[0]!;
    ws.open();

    ws.receiveText(
      JSON.stringify({
        event: {
          topic: "settings.changed",
          seq: 1,
          timestampMs: 123,
          payload: { key: "appearance" },
        },
      })
    );
    ws.receiveBinary(
      encodeBinaryFrame({
        opcode: BinaryOpcode.Data,
        channelId: 101,
        payload: new TextEncoder().encode("hello-pty"),
      })
    );

    expect(receivedExact).toEqual(["settings.changed"]);
    expect(receivedWildcard).toEqual([1]);
    expect(receivedBinary).toEqual(["hello-pty"]);

    unsubExact();
    unsubWild();
    unsubBin();

    ws.receiveText(
      JSON.stringify({
        event: { topic: "settings.changed", seq: 2, timestampMs: 124, payload: {} },
      })
    );
    expect(receivedExact).toEqual(["settings.changed"]);
    expect(receivedWildcard).toEqual([1]);
    transport.close();
  });
});
