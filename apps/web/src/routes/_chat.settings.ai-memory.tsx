import { createFileRoute } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { AiMemorySettingsPanel } from "../components/settings/memory/AiMemorySettingsPanel";
import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function AiMemorySettingsRoute() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="ai-memory" title={gt`AI Memory (Akita)`}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>Connect an environment to configure AI Memory (Akita) and project memory links.</T>
          </p>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <AiMemorySettingsPanel
        key={environment.environmentId}
        environmentId={environment.environmentId}
      />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/ai-memory")({
  component: AiMemorySettingsRoute,
});
