import { createFileRoute } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { CollabSettingsPanel } from "../components/settings/collab/CollabSettingsPanel";
import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function CollabSettingsRoute() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="collab-connection" title={gt`Harpia Collab Server`}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment to configure Harpia Collab Server and teammate invites.</T>
          </p>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <CollabSettingsPanel
        key={environment.environmentId}
        environmentId={environment.environmentId}
      />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/collab")({
  component: CollabSettingsRoute,
});
