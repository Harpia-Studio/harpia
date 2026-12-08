import { invoke } from "@tauri-apps/api/core";
import type { HostTarget } from "./generated/HostTarget";
import type { PingParams } from "./generated/PingParams";
import type { PingResult } from "./generated/PingResult";
import type { RpcErrorCode } from "./generated/RpcErrorCode";
import type { RpcRequest } from "./generated/RpcRequest";
import type { RpcResponse } from "./generated/RpcResponse";
import type { SystemInfo } from "./generated/SystemInfo";
import {
  BinaryOpcode,
  assertValidChannelId,
  decodeBinaryFrame,
  encodeBinaryFrame,
  type BinaryFrame,
} from "./binary";

export type TransportKind = "tauri-ipc" | "websocket";

export class HarpiaRpcError extends Error {
  readonly code: RpcErrorCode;

  constructor(code: RpcErrorCode, message: string) {
    super(message);
    this.name = "HarpiaRpcError";
    this.code = code;
  }
}

export interface HarpiaTransport {
  readonly kind: TransportKind;
  readonly endpointLabel: string;
  call<TResult>(method: string, params?: unknown, target?: HostTarget | null): Promise<TResult>;
  echoBinaryFrame(channelId: number, payload: Uint8Array): Promise<BinaryFrame>;
  systemInfo(): Promise<SystemInfo>;
  ping(params?: PingParams): Promise<PingResult>;
  close?(): void;
}

let nextRequestId = 1;
function makeId(): string {
  nextRequestId += 1;
  return `req-${nextRequestId}`;
}

function throwIfFailed(method: string, response: RpcResponse): void {
  if (!response.ok) {
    const code: RpcErrorCode = response.error?.code ?? "INTERNAL_ERROR";
    const message = response.error?.message ?? `RPC ${method} failed`;
    throw new HarpiaRpcError(code, message);
  }
}

function normalizeInvokeError(err: unknown): Error {
  if (err instanceof Error) return err;
  return new HarpiaRpcError("INTERNAL_ERROR", typeof err === "string" ? err : String(err));
}

export class TauriTransport implements HarpiaTransport {
  readonly kind: TransportKind = "tauri-ipc";
  readonly endpointLabel = "Tauri v2 Native IPC";

  async call<TResult>(
    method: string,
    params: unknown = null,
    target: HostTarget | null = null
  ): Promise<TResult> {
    const request: RpcRequest = {
      id: makeId(),
      method,
      params,
      target,
    };
    let response: RpcResponse;
    try {
      response = await invoke<RpcResponse>("harpia_rpc", { request });
    } catch (err) {
      throw normalizeInvokeError(err);
    }
    throwIfFailed(method, response);
    return response.result as TResult;
  }

  async echoBinaryFrame(channelId: number, payload: Uint8Array): Promise<BinaryFrame> {
    assertValidChannelId(channelId);
    const encoded = encodeBinaryFrame({
      opcode: BinaryOpcode.Data,
      channelId,
      payload,
    });
    let echoed: number[];
    try {
      echoed = await invoke<number[]>("harpia_binary_echo", {
        frame: Array.from(encoded),
      });
    } catch (err) {
      throw normalizeInvokeError(err);
    }
    const decoded = decodeBinaryFrame(new Uint8Array(echoed));
    if (decoded.opcode !== BinaryOpcode.Data || decoded.channelId !== channelId) {
      throw new HarpiaRpcError(
        "INTERNAL_ERROR",
        `binary echo mismatch: expected Data on ch#${channelId}, got opcode=${decoded.opcode} ch#${decoded.channelId}`
      );
    }
    return decoded;
  }

  systemInfo(): Promise<SystemInfo> {
    return this.call<SystemInfo>("system.info", null);
  }

  ping(params: PingParams = { message: "desktop-ui" }): Promise<PingResult> {
    return this.call<PingResult>("system.ping", params);
  }
}

interface BinaryWaiter {
  resolve: (frame: BinaryFrame) => void;
  reject: (err: Error) => void;
}

export class WebSocketTransport implements HarpiaTransport {
  readonly kind: TransportKind = "websocket";
  readonly endpointLabel: string;
  private readonly wsUrl: string;
  private socket: WebSocket | null = null;
  private connectingSocket: WebSocket | null = null;
  private connectingPromise: Promise<WebSocket> | null = null;
  private connectingReject: ((err: Error) => void) | null = null;
  private connectionEpoch = 0;
  private readonly pendingRpc = new Map<
    string,
    { resolve: (res: RpcResponse) => void; reject: (err: Error) => void }
  >();
  private readonly pendingBinaryByChannel = new Map<number, BinaryWaiter[]>();

  constructor(wsUrl?: string) {
    let resolved = wsUrl;
    if (!resolved) {
      if (typeof window === "undefined") {
        throw new Error("WebSocketTransport requires an explicit wsUrl outside browser environments");
      }
      resolved = `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws`;
    }
    this.wsUrl = resolved;
    this.endpointLabel = resolved;
  }

  close(): void {
    this.connectionEpoch += 1;
    const active = this.socket;
    const connecting = this.connectingSocket;
    const rejectConnecting = this.connectingReject;
    this.socket = null;
    this.connectingSocket = null;
    this.connectingPromise = null;
    this.connectingReject = null;

    const closedErr = new Error("WebSocket transport closed");
    if (rejectConnecting) {
      rejectConnecting(closedErr);
    }
    this.rejectAllPending(closedErr);

    for (const sock of [active, connecting]) {
      if (
        sock &&
        (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING)
      ) {
        sock.close(1000, "client closing");
      }
    }
  }

  private rejectAllPending(reason: Error): void {
    for (const entry of this.pendingRpc.values()) {
      entry.reject(reason);
    }
    this.pendingRpc.clear();

    for (const queue of this.pendingBinaryByChannel.values()) {
      for (const waiter of queue) {
        waiter.reject(reason);
      }
    }
    this.pendingBinaryByChannel.clear();
  }

  private ensureSocket(): Promise<WebSocket> {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.socket);
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    const epoch = this.connectionEpoch;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl);
      ws.binaryType = "arraybuffer";
    } catch (err) {
      return Promise.reject(
        err instanceof Error ? err : new Error(`Failed to construct WebSocket: ${String(err)}`)
      );
    }

    const promise = new Promise<WebSocket>((resolve, reject) => {
      this.connectingSocket = ws;
      this.connectingReject = reject;

      ws.onopen = () => {
        if (this.connectionEpoch !== epoch) {
          ws.close(1000, "superseded");
          return;
        }
        if (this.connectingPromise === promise) {
          this.connectingPromise = null;
          this.connectingSocket = null;
          this.connectingReject = null;
        }
        this.socket = ws;
        resolve(ws);
      };

      ws.onerror = () => {
        if (this.connectingPromise === promise) {
          this.connectingPromise = null;
          this.connectingSocket = null;
          this.connectingReject = null;
          reject(new Error(`WebSocket connection failed (${this.wsUrl})`));
        }
      };

      ws.onclose = (ev) => {
        const wasActive = this.socket === ws;
        if (wasActive) {
          this.socket = null;
        }
        if (this.connectingPromise === promise) {
          this.connectingPromise = null;
          this.connectingSocket = null;
          this.connectingReject = null;
          reject(new Error(`WebSocket closed during connect (${ev.code})`));
        }
        if (wasActive) {
          this.rejectAllPending(
            new Error(`WebSocket closed (${ev.code}${ev.reason ? `: ${ev.reason}` : ""})`)
          );
        }
      };

      ws.onmessage = (event) => {
        try {
          if (typeof event.data === "string") {
            const parsed = JSON.parse(event.data) as RpcResponse;
            const pending = this.pendingRpc.get(parsed.id);
            if (pending) {
              this.pendingRpc.delete(parsed.id);
              pending.resolve(parsed);
            }
          } else if (event.data instanceof ArrayBuffer) {
            const frame = decodeBinaryFrame(new Uint8Array(event.data));
            const queue = this.pendingBinaryByChannel.get(frame.channelId);
            if (!queue || queue.length === 0) return;

            if (frame.opcode === BinaryOpcode.Close) {
              this.pendingBinaryByChannel.delete(frame.channelId);
              const closedErr = new Error(`Binary channel ${frame.channelId} closed by server`);
              for (const waiter of queue) {
                waiter.reject(closedErr);
              }
              return;
            }

            const waiter = queue.shift();
            if (queue.length === 0) {
              this.pendingBinaryByChannel.delete(frame.channelId);
            }
            if (waiter) {
              waiter.resolve(frame);
            }
          }
        } catch (err) {
          if (this.socket === ws) {
            this.socket = null;
          }
          this.rejectAllPending(
            err instanceof Error ? err : new Error(`Malformed WebSocket frame: ${String(err)}`)
          );
          ws.close(1002, "protocol error");
        }
      };
    });

    this.connectingPromise = promise;
    return promise;
  }

  async call<TResult>(
    method: string,
    params: unknown = null,
    target: HostTarget | null = null
  ): Promise<TResult> {
    const ws = await this.ensureSocket();
    if (ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket is not open");
    }
    const id = makeId();
    const request: RpcRequest = { id, method, params, target };
    const response = await new Promise<RpcResponse>((resolve, reject) => {
      this.pendingRpc.set(id, { resolve, reject });
      try {
        ws.send(JSON.stringify(request));
      } catch (err) {
        this.pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    throwIfFailed(method, response);
    return response.result as TResult;
  }

  async echoBinaryFrame(channelId: number, payload: Uint8Array): Promise<BinaryFrame> {
    assertValidChannelId(channelId);
    const ws = await this.ensureSocket();
    if (ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket is not open");
    }
    const encoded = encodeBinaryFrame({
      opcode: BinaryOpcode.Data,
      channelId,
      payload,
    });
    return new Promise<BinaryFrame>((resolve, reject) => {
      const queue = this.pendingBinaryByChannel.get(channelId) ?? [];
      const waiter: BinaryWaiter = { resolve, reject };
      queue.push(waiter);
      this.pendingBinaryByChannel.set(channelId, queue);
      try {
        ws.send(encoded);
      } catch (err) {
        const idx = queue.indexOf(waiter);
        if (idx >= 0) queue.splice(idx, 1);
        if (queue.length === 0) this.pendingBinaryByChannel.delete(channelId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  systemInfo(): Promise<SystemInfo> {
    return this.call<SystemInfo>("system.info", null);
  }

  ping(params: PingParams = { message: "web-ui" }): Promise<PingResult> {
    return this.call<PingResult>("system.ping", params);
  }
}
