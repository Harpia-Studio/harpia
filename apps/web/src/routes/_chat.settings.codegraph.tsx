import { createFileRoute } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { CodeGraphSettingsPanel } from "../components/settings/codegraph/CodeGraphSettingsPanel";
import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function CodeGraphSettingsRoute() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="codegraph" title={gt`CodeGraph`}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment to configure CodeGraph symbol indexing.</T>
          </p>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  const supported =
    environment.serverConfig === null
      ? null
      : environment.serverConfig.environment.capabilities.codeGraph === true;
  return (
    <SettingsPageContainer>
      <CodeGraphSettingsPanel
        key={environment.environmentId}
        environmentId={environment.environmentId}
        supported={supported}
      />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/codegraph")({
  component: CodeGraphSettingsRoute,
});
