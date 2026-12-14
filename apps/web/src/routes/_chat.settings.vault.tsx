import { createFileRoute } from "@tanstack/react-router";
import { T } from "gt-react";

import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { VaultSettingsPanel } from "../components/settings/vault/VaultSettingsPanel";

function VaultSettingsRoute() {
  const setting = useSearchableSetting();
  const { scope, environment } = useSettingsScope();
  const connected = environment?.connection.phase === "connected";
  const projectScoped = scope.kind === "project" || scope.kind === "checkout";

  return (
    <SettingsPageContainer>
      {connected ? (
        <VaultSettingsPanel
          key={`vault:${environment.environmentId}`}
          environment={environment}
          projectScoped={projectScoped}
        />
      ) : (
        <SettingsSection {...setting("vault-overview")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              Connect an environment to manage its encrypted vault, API keys, CLI profiles, Secret
              Shield, and Managed Sudo.
            </T>
          </p>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/vault")({
  component: VaultSettingsRoute,
});
