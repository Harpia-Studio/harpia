import "./init-desktop-env";
import { createRoot } from "react-dom/client";
import { TauriTransport } from "@harpia/protocol";
import { StudioAppRoot } from "@harpia/studio-ui";

declare const __HARPIA_CHANNEL__: string | undefined;

interface HarpiaBootBridge {
  setStage?: (step: number, label: string, progress: number) => void;
  finish?: (label?: string) => void;
}

const bootBridge = (window as unknown as { __HARPIA_BOOT__?: HarpiaBootBridge }).__HARPIA_BOOT__;

function fallbackUpdateBoot(step: number, label: string, progress: number): void {
  const internals = (
    window as unknown as {
      __TAURI_INTERNALS__?: {
        invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
      };
    }
  ).__TAURI_INTERNALS__;
  if (internals?.invoke) {
    void internals.invoke("harpia_splash_stage", { step, label, progress }).catch(() => {});
  }
  if (bootBridge?.setStage) {
    bootBridge.setStage(step, label, progress);
    return;
  }
  const root = document.getElementById("harpia-boot-splash");
  if (!root) return;
  const fill = root.querySelector<HTMLElement>(".hb-fill");
  const stepEl = root.querySelector<HTMLElement>(".hb-step");
  const statusEl = root.querySelector<HTMLElement>(".hb-status");
  if (fill) fill.style.transform = `scaleX(${progress.toFixed(3)})`;
  if (stepEl) stepEl.textContent = `${step}/4`;
  if (statusEl) statusEl.textContent = label;
}

function fallbackFinishBoot(): void {
  if (bootBridge?.finish) {
    bootBridge.finish("Ready");
    return;
  }
  const root = document.getElementById("harpia-boot-splash");
  if (!root) return;
  root.classList.add("is-leaving");
  window.setTimeout(() => {
    root.remove();
    document.getElementById("harpia-boot-splash-style")?.remove();
    document.getElementById("harpia-boot-splash-theme")?.remove();
  }, 260);
}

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

fallbackUpdateBoot(2, "Connecting core", 0.52);

const transport = new TauriTransport();
const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<StudioAppRoot transport={transport} />);
  // Safety net: hydration normally calls finish() at stage 4/4,
  // but guarantee dismissal even if a startup probe stalls or CSP blocks inline script.
  window.setTimeout(() => {
    fallbackFinishBoot();
  }, 1500);
}
