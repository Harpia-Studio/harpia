import { createRoot } from "react-dom/client";
import { TauriTransport } from "@harpia/protocol";
import { StudioAppRoot } from "@harpia/studio-ui";
import thirdPartyLicenses from "../../../THIRD_PARTY_LICENSES.md?raw";

const transport = new TauriTransport();
const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StudioAppRoot transport={transport} thirdPartyLicensesText={thirdPartyLicenses} />
  );
}
