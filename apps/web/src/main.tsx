import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WebSocketTransport } from "@harpia/protocol";
import { HarpiaApp } from "@harpia/ui";
import "@harpia/ui/styles.css";
import thirdPartyLicenses from "../../../THIRD_PARTY_LICENSES.md?raw";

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

const queryWs = resolveSafeWsUrl(
  new URLSearchParams(window.location.search).get("ws")?.trim()
);
const envWs = resolveSafeWsUrl((import.meta.env.VITE_HARPIA_WS_URL as string | undefined)?.trim());
const transport = new WebSocketTransport(queryWs ?? envWs);

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <HarpiaApp transport={transport} thirdPartyLicensesText={thirdPartyLicenses} />
    </StrictMode>
  );
}
