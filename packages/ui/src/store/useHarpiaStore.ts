import { create } from "zustand";
import type { HarpiaTransport, PingResult, SystemInfo } from "@harpia/protocol";

export interface PingMeasurement {
  result: PingResult;
  latencyMs: number;
}

export interface BinaryEchoMeasurement {
  channelId: number;
  sentText: string;
  receivedText: string;
  matched: boolean;
  latencyMs: number;
}

interface HarpiaUiState {
  systemInfo: SystemInfo | null;
  lastPing: PingMeasurement | null;
  lastBinaryEcho: BinaryEchoMeasurement | null;
  error: string | null;
  isLoading: boolean;
  licensesOpen: boolean;
  setLicensesOpen: (open: boolean) => void;
  resetForTransport: () => void;
  refreshInfo: (transport: HarpiaTransport) => Promise<void>;
  runPing: (transport: HarpiaTransport) => Promise<void>;
  runBinaryEcho: (transport: HarpiaTransport) => Promise<void>;
}

let infoSeq = 0;
let pingSeq = 0;
let binarySeq = 0;

export const useHarpiaStore = create<HarpiaUiState>((set) => ({
  systemInfo: null,
  lastPing: null,
  lastBinaryEcho: null,
  error: null,
  isLoading: false,
  licensesOpen: false,
  setLicensesOpen: (open) => set({ licensesOpen: open }),

  resetForTransport: () => {
    infoSeq += 1;
    pingSeq += 1;
    binarySeq += 1;
    set({
      systemInfo: null,
      lastPing: null,
      lastBinaryEcho: null,
      error: null,
      isLoading: false,
    });
  },

  refreshInfo: async (transport) => {
    const seq = ++infoSeq;
    set({ isLoading: true, error: null });
    try {
      const info = await transport.systemInfo();
      if (seq !== infoSeq) return;
      set({ systemInfo: info, isLoading: false });
    } catch (err) {
      if (seq !== infoSeq) return;
      set({
        error: err instanceof Error ? err.message : String(err),
        isLoading: false,
      });
    }
  },

  runPing: async (transport) => {
    const seq = ++pingSeq;
    try {
      const start = performance.now();
      const result = await transport.ping({ message: `ping-from-${transport.kind}` });
      if (seq !== pingSeq) return;
      const latencyMs = Math.round((performance.now() - start) * 100) / 100;
      set({ lastPing: { result, latencyMs }, error: null });
    } catch (err) {
      if (seq !== pingSeq) return;
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  runBinaryEcho: async (transport) => {
    const seq = ++binarySeq;
    try {
      const channelId = 7;
      const sentText = `harpia-mux-${Date.now()}-${seq}`;
      const payload = new TextEncoder().encode(sentText);
      const start = performance.now();
      const echoed = await transport.echoBinaryFrame(channelId, payload);
      if (seq !== binarySeq) return;
      const latencyMs = Math.round((performance.now() - start) * 100) / 100;
      const receivedText = new TextDecoder().decode(echoed.payload);
      set({
        lastBinaryEcho: {
          channelId: echoed.channelId,
          sentText,
          receivedText,
          matched: echoed.channelId === channelId && receivedText === sentText,
          latencyMs,
        },
        error: null,
      });
    } catch (err) {
      if (seq !== binarySeq) return;
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },
}));
