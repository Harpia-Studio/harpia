import { createFileRoute } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { WakaTimeSettingsPanel } from "../components/settings/wakatime/WakaTimeSettingsPanel";

function WakaTimeSettingsRoute() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="wakatime-tracking" title={gt`Hour Tracking (WakaTime)`}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment to configure WakaTime hour tracking and Relay mode.</T>
          </p>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <WakaTimeSettingsPanel
        key={environment.environmentId}
        environmentId={environment.environmentId}
      />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/wakatime")({
  component: WakaTimeSettingsRoute,
});
