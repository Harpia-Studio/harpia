import { createRoot } from "react-dom/client";
import { TauriTransport } from "@harpia/protocol";
import { StudioAppRoot } from "@harpia/studio-ui";
import thirdPartyLicenses from "../../../THIRD_PARTY_LICENSES.md?raw";

const BOOT_SPLASH_ELEMENT_ID = "harpia-boot-splash";
const BOOT_SPLASH_STYLE_ID = "harpia-boot-splash-style";
const BOOT_SPLASH_SCRIPT_ID = "harpia-boot-splash-theme";

declare const __HARPIA_CHANNEL__: string | undefined;

const channel = typeof __HARPIA_CHANNEL__ === "string" ? __HARPIA_CHANNEL__ : "prod";
const faviconHref =
  channel === "dev"
    ? "/favicon-dev.svg"
    : channel === "preview"
      ? "/favicon-preview.svg"
      : "/favicon.svg";
const iconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
if (iconLink) {
  iconLink.href = faviconHref;
}

/**
 * Dismisses the pre-JS CAD Blueprint boot splash smoothly once React has painted its first frame.
 * Holds for a short 780ms floor from navigation start so the vector assembly reads cleanly on fast
 * machines, while adding 0ms extra wait when boot took longer (and 0ms under prefers-reduced-motion).
 */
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

const transport = new TauriTransport();
const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StudioAppRoot transport={transport} thirdPartyLicensesText={thirdPartyLicenses} />
  );
  // Use setTimeout instead of requestAnimationFrame because WebKitGTK pauses rAF
  // when a newly opened window is unfocused, which would stall dismissal until click.
  dismissBootSplash();
}
