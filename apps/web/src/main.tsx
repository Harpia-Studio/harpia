import { createRoot } from "react-dom/client";
import { finishBootSplash, updateBootSplashStage } from "@harpia/brand";
import { WebSocketTransport } from "@harpia/protocol";
import { StudioAppRoot } from "@harpia/studio-ui";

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

updateBootSplashStage(1, "Connecting core...", 0.52);

const queryWs = resolveSafeWsUrl(
  new URLSearchParams(window.location.search).get("ws")?.trim()
);
const envWs = resolveSafeWsUrl((import.meta.env.VITE_HARPIA_WS_URL as string | undefined)?.trim());
const transport = new WebSocketTransport(queryWs ?? envWs);

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<StudioAppRoot transport={transport} />);
  window.setTimeout(() => {
    finishBootSplash("Connecting core...");
  }, 600);
}
