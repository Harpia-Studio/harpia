import { createFileRoute } from "@tanstack/react-router";

import { SecretsSettingsPanel } from "../components/settings/SecretsSettings";

export const Route = createFileRoute("/_chat/settings/secrets")({
  component: SecretsSettingsRoute,
});

function SecretsSettingsRoute() {
  return <SecretsSettingsPanel />;
}
