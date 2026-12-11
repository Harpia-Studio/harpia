import { afterEach, describe, expect, it, vi } from "vitest";
import { BinaryOpcode, encodeBinaryFrame } from "./binary";
import type { PushEvent } from "./generated/PushEvent";
import {
  HarpiaRpcError,
  TauriTransport,
  TransportReconnectError,
  WebSocketTransport,
} from "./transport";

const { mockInvoke, mockListen } = vi.hoisted(() => ({
  mockInvoke: vi.fn(),
  mockListen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mockInvoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: mockListen,
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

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

describe("TauriTransport listener readiness", () => {
  afterEach(() => {
    mockInvoke.mockReset();
    mockListen.mockReset();
  });

  it("awaits async listen() registration in connect() and before dispatching early RPCs so early events and binary frames are never dropped", async () => {
    const eventDeferred = createDeferred<() => void>();
    const binaryDeferred = createDeferred<() => void>();
    const unlistenEvent = vi.fn();
    const unlistenBinary = vi.fn();

    let eventHandler: ((ev: { payload: PushEvent }) => void) | null = null;
    let binaryHandler: ((ev: { payload: number[] }) => void) | null = null;

    mockListen.mockImplementation((channel: string, cb: (ev: { payload: unknown }) => void) => {
      if (channel === "harpia://event") {
        eventHandler = cb as (ev: { payload: PushEvent }) => void;
        return eventDeferred.promise;
      }
      if (channel === "harpia://binary") {
        binaryHandler = cb as (ev: { payload: number[] }) => void;
        return binaryDeferred.promise;
      }
      throw new Error(`Unexpected listen channel: ${channel}`);
    });

    const transport = new TauriTransport();
    const receivedEvents: PushEvent[] = [];
    const receivedFrames: string[] = [];

    transport.subscribe("boot.ready", (evt) => receivedEvents.push(evt));
    transport.subscribeBinary(7, (frame) => {
      receivedFrames.push(new TextDecoder().decode(frame.payload));
    });

    let connectResolved = false;
    const connectPromise = transport.connect().then(() => {
      connectResolved = true;
    });

    mockInvoke.mockImplementation(async (cmd: string, args: { request?: { id: string } }) => {
      expect(cmd).toBe("harpia_rpc");
      // Emit early push event and initial PTY binary frame synchronously during the first RPC
      eventHandler?.({
        payload: { topic: "boot.ready", seq: 1, timestampMs: 100, payload: { ok: true } },
      });
      binaryHandler?.({
        payload: Array.from(
          encodeBinaryFrame({
            opcode: BinaryOpcode.Data,
            channelId: 7,
            payload: new TextEncoder().encode("initial-pty-banner"),
          })
        ),
      });
      return {
        id: args.request?.id ?? "req",
        ok: true,
        result: { started: true },
        error: null,
        protocolVersion: 1,
      };
    });

    // Call before connect() completes: must wait for both listen() promises before invoking
    const rpcPromise = transport.call<{ started: boolean }>("terminal.create", { cwd: "/tmp" });

    await flushMicrotasks();
    expect(mockListen).toHaveBeenCalledTimes(2);
    expect(connectResolved).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalled();

    // Resolving only the event listener is not enough; binary listener must also be ready
    eventDeferred.resolve(unlistenEvent);
    await flushMicrotasks();
    expect(connectResolved).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalled();

    // Once binary listener also resolves, connect() resolves and RPC dispatches cleanly
    binaryDeferred.resolve(unlistenBinary);
    await connectPromise;
    expect(connectResolved).toBe(true);

    await expect(rpcPromise).resolves.toEqual({ started: true });
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockListen).toHaveBeenCalledTimes(2);
    expect(receivedEvents).toHaveLength(1);
    expect(receivedEvents[0]?.topic).toBe("boot.ready");
    expect(receivedFrames).toEqual(["initial-pty-banner"]);

    transport.close();
    expect(unlistenEvent).toHaveBeenCalledTimes(1);
    expect(unlistenBinary).toHaveBeenCalledTimes(1);
  });

  it("unregisters late listen() handles and rejects pending call when close() runs mid-connect", async () => {
    const eventDeferred = createDeferred<() => void>();
    const binaryDeferred = createDeferred<() => void>();
    const unlistenEvent = vi.fn();
    const unlistenBinary = vi.fn();

    mockListen.mockImplementation((channel: string) => {
      if (channel === "harpia://event") return eventDeferred.promise;
      if (channel === "harpia://binary") return binaryDeferred.promise;
      throw new Error(`Unexpected listen channel: ${channel}`);
    });

    const transport = new TauriTransport();
    const rpcPromise = transport.call("system.ping");

    await flushMicrotasks();
    transport.close();

    eventDeferred.resolve(unlistenEvent);
    binaryDeferred.resolve(unlistenBinary);

    await expect(rpcPromise).rejects.toThrow(/closed/);
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(unlistenEvent).toHaveBeenCalledTimes(1);
    expect(unlistenBinary).toHaveBeenCalledTimes(1);
  });
});

describe("WebSocketTransport state machine", () => {
  afterEach(() => {
    FakeWebSocket.instances = [];
    vi.useRealTimers();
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

  it("auto-reconnects with exponential backoff, rejects in-flight RPCs cleanly, preserves subscriptions, and emits resync.required", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const transport = new WebSocketTransport("ws://127.0.0.1:4173/ws", {
      random: () => 0,
    });

    const resyncEvents: PushEvent[] = [];
    const taskEvents: PushEvent[] = [];
    const wildcardTopics: string[] = [];
    const binaryPayloads: string[] = [];

    transport.subscribe("resync.required", (evt) => resyncEvents.push(evt));
    transport.subscribe("tasks.updated", (evt) => taskEvents.push(evt));
    transport.subscribe("*", (evt) => wildcardTopics.push(evt.topic));
    transport.subscribeBinary(55, (frame) => {
      binaryPayloads.push(new TextDecoder().decode(frame.payload));
    });

    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    // Initial connect must not emit synthetic resync.required
    expect(resyncEvents).toHaveLength(0);

    const inflightRpc = transport.call("workspace.list");
    await flushMicrotasks();
    expect(ws1.sent).toHaveLength(1);

    // Unexpected disconnect rejects in-flight RPC with a reconnectable error
    ws1.close(1006, "network drop");
    await expect(inflightRpc).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportReconnectError && err.reconnectable
    );

    // New RPCs while waiting on reconnect backoff must reject immediately instead of hanging
    await expect(transport.call("git.status")).rejects.toSatisfy(
      (err: unknown) => err instanceof TransportReconnectError && err.reconnectable
    );
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Verify exponential backoff schedule: 500ms -> 1s -> 2s -> 4s -> 8s -> 10s (cap)
    const expectedDelays = [500, 1000, 2000, 4000, 8000, 10_000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const delay = expectedDelays[i]!;
      const countBefore = FakeWebSocket.instances.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(FakeWebSocket.instances).toHaveLength(countBefore);
      await vi.advanceTimersByTimeAsync(1);
      expect(FakeWebSocket.instances).toHaveLength(countBefore + 1);

      const attemptWs = FakeWebSocket.instances[countBefore]!;
      if (i < expectedDelays.length - 1) {
        attemptWs.close(1006, "still down");
      } else {
        attemptWs.open();
      }
    }

    // Reconnect must emit synthetic local resync.required event
    expect(resyncEvents).toHaveLength(1);
    expect(resyncEvents[0]).toMatchObject({
      topic: "resync.required",
      payload: { reason: "reconnected" },
    });
    expect(wildcardTopics).toContain("resync.required");

    const reconnectedWs = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;

    // Existing event and binary channel subscriptions keep receiving on the new socket
    reconnectedWs.receiveText(
      JSON.stringify({
        event: {
          topic: "tasks.updated",
          seq: 10,
          timestampMs: 500,
          payload: { id: "t-1" },
        },
      })
    );
    reconnectedWs.receiveBinary(
      encodeBinaryFrame({
        opcode: BinaryOpcode.Data,
        channelId: 55,
        payload: new TextEncoder().encode("after-reconnect"),
      })
    );
    expect(taskEvents).toHaveLength(1);
    expect(binaryPayloads).toEqual(["after-reconnect"]);

    // Server-emitted resync.required (e.g. RecvError::Lagged) is also forwarded cleanly
    reconnectedWs.receiveText(
      JSON.stringify({
        event: {
          topic: "resync.required",
          seq: 11,
          timestampMs: 501,
          payload: { reason: "lagged", skipped: 4 },
        },
      })
    );
    expect(resyncEvents).toHaveLength(2);
    expect(resyncEvents[1]?.payload).toEqual({ reason: "lagged", skipped: 4 });

    // Backoff resets after successful reconnect: next drop retries after 500ms, not 10s
    const countBeforeSecondDrop = FakeWebSocket.instances.length;
    reconnectedWs.close(1006, "second drop");
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeWebSocket.instances).toHaveLength(countBeforeSecondDrop + 1);

    transport.close();
  });

  it("cancels pending reconnect timer immediately on close() and skips reconnect on permanent auth failures", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);

    // 1) Manual close() cancels pending backoff timer and prevents future reconnects
    const transport = new WebSocketTransport("ws://127.0.0.1:4173/ws", {
      random: () => 0,
    });
    const resyncEvents: PushEvent[] = [];
    transport.subscribe("resync.required", (evt) => resyncEvents.push(evt));

    const ws1 = FakeWebSocket.instances[0]!;
    ws1.open();
    ws1.close(1006, "dropped");

    await vi.advanceTimersByTimeAsync(250);
    transport.close();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(resyncEvents).toHaveLength(0);

    // 2) Permanent auth failures (4001 / 1008) must not trigger auto-reconnect
    FakeWebSocket.instances = [];
    for (const authCode of [4001, 1008]) {
      const authTransport = new WebSocketTransport("ws://127.0.0.1:4173/ws", {
        random: () => 0,
      });
      const rpcP = authTransport.call("system.info");
      const sock = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      sock.open();
      await flushMicrotasks();

      const countBeforeClose = FakeWebSocket.instances.length;
      sock.close(authCode, "unauthorized");
      await expect(rpcP).rejects.toSatisfy(
        (err: unknown) => err instanceof Error && !(err instanceof TransportReconnectError)
      );

      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeWebSocket.instances).toHaveLength(countBeforeClose);
      authTransport.close();
    }
  });
});
