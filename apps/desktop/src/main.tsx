import { createRoot } from "react-dom/client";
import { TauriTransport } from "@harpia/protocol";
import { StudioAppRoot } from "@harpia/studio-ui";
import thirdPartyLicenses from "../../../THIRD_PARTY_LICENSES.md?raw";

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

const transport = new TauriTransport();
const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StudioAppRoot transport={transport} thirdPartyLicensesText={thirdPartyLicenses} />
  );
}
