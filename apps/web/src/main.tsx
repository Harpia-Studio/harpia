import { createRoot } from "react-dom/client";
import { WebSocketTransport } from "@harpia/protocol";
import { StudioAppRoot } from "@harpia/studio-ui";

interface HarpiaBootBridge {
  setStage?: (step: number, label: string, progress: number) => void;
  finish?: (label?: string) => void;
}

const bootBridge = (window as unknown as { __HARPIA_BOOT__?: HarpiaBootBridge }).__HARPIA_BOOT__;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function resolveSafeWsUrl(candidate: string | undefined): string | undefined {
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    const isSameOrigin = parsed.host === window.location.host;
    const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname);
    if (!isSameOrigin && !isLoopback) return undefined;
    if (window.location.protocol === "https:" && parsed.protocol === "ws:" && !isLoopback) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

bootBridge?.setStage?.(2, "Connecting core", 0.52);

const queryWs = resolveSafeWsUrl(
  new URLSearchParams(window.location.search).get("ws")?.trim()
);
const envWs = resolveSafeWsUrl((import.meta.env.VITE_HARPIA_WS_URL as string | undefined)?.trim());
const transport = new WebSocketTransport(queryWs ?? envWs);

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StudioAppRoot transport={transport} />
  );
  window.setTimeout(() => {
    bootBridge?.finish?.("Ready");
  }, 2400);
}
