import { createRoot } from "react-dom/client";
import { WebSocketTransport } from "@harpia/protocol";
import { StudioAppRoot } from "@harpia/studio-ui";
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

const BOOT_SPLASH_ELEMENT_ID = "harpia-boot-splash";
const BOOT_SPLASH_STYLE_ID = "harpia-boot-splash-style";
const BOOT_SPLASH_SCRIPT_ID = "harpia-boot-splash-theme";

function dismissBootSplash(): void {
  const splash = document.getElementById(BOOT_SPLASH_ELEMENT_ID);
  if (!splash) return;

  const reducedMotion =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const minBeatMs = reducedMotion ? 0 : 650;
  const elapsedMs = typeof performance !== "undefined" ? performance.now() : minBeatMs;
  const waitMs = Math.max(0, Math.round(minBeatMs - elapsedMs));

  const removeNodes = () => {
    splash.remove();
    document.getElementById(BOOT_SPLASH_STYLE_ID)?.remove();
    document.getElementById(BOOT_SPLASH_SCRIPT_ID)?.remove();
    document.body.style.removeProperty("background");
    document.body.style.removeProperty("margin");
  };

  window.setTimeout(() => {
    splash.classList.add("is-leaving");
    const safety = window.setTimeout(removeNodes, reducedMotion ? 160 : 320);
    splash.addEventListener(
      "transitionend",
      () => {
        window.clearTimeout(safety);
        removeNodes();
      },
      { once: true }
    );
  }, waitMs);
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StudioAppRoot transport={transport} thirdPartyLicensesText={thirdPartyLicenses} />
  );
  dismissBootSplash();
}
