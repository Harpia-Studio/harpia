import { createFileRoute } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { GlobalRulesPanel } from "../components/settings/rules/GlobalRulesPanel";
import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function GlobalRulesSettingsRoute() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="global-rules" title={gt`Global agent rules`}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              Connect an environment to edit global agent instructions and sync provider rule
              targets.
            </T>
          </p>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <GlobalRulesPanel key={environment.environmentId} environmentId={environment.environmentId} />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/global-rules")({
  component: GlobalRulesSettingsRoute,
});
