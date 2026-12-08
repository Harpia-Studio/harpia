import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { TauriTransport } from "@harpia/protocol";
import { HarpiaApp } from "@harpia/ui";
import "@harpia/ui/styles.css";
import thirdPartyLicenses from "../../../THIRD_PARTY_LICENSES.md?raw";

const transport = new TauriTransport();
const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <HarpiaApp transport={transport} thirdPartyLicensesText={thirdPartyLicenses} />
    </StrictMode>
  );
}
