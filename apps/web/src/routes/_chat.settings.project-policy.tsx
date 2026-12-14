import { createFileRoute } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { ProjectPolicyPanel } from "../components/settings/policy/ProjectPolicyPanel";
import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function ProjectPolicySettingsRoute() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="policy-guardrails" title={gt`Project policy & guardrails`}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              Connect an environment to configure policy rules, approvals, Peer Guard, and Git
              pre-push hooks.
            </T>
          </p>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <ProjectPolicyPanel
        key={environment.environmentId}
        environmentId={environment.environmentId}
      />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/project-policy")({
  component: ProjectPolicySettingsRoute,
});
