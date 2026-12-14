import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { KeyRoundIcon, RefreshCwIcon, ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";

import type { EnvironmentPresentation } from "../../../state/environments";
import { useEnvironmentSessionState } from "../../../state/session";
import { vaultAtoms } from "../../../state/vault";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import {
  classifyProviderEnvironmentAccess,
  resolveRemoteOperateAccess,
} from "../ProviderSettingsPanel.logic";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import { VaultApiKeysSection } from "./VaultApiKeysSection";
import { VaultCliProfilesSection } from "./VaultCliProfilesSection";
import { VaultGrantsAuditSection } from "./VaultGrantsAuditSection";
import { VaultProtectionSection } from "./VaultProtectionSection";
import { VaultSecretsSection } from "./VaultSecretsSection";

export function VaultSettingsPanel({
  environment,
  projectScoped,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectScoped: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const environmentId = environment.environmentId;
  const sessionState = useEnvironmentSessionState(environmentId);
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: sessionState.data,
      isPending: sessionState.isPending,
      hasError: sessionState.hasError,
    }),
  });
  const readOnly = access.kind !== "editable" || projectScoped;

  const snapshotAtom = vaultAtoms.snapshot({ environmentId, input: {} });
  const snapshotResult = useAtomValue(snapshotAtom);
  const refreshSnapshot = useAtomRefresh(snapshotAtom);

  if (AsyncResult.isFailure(snapshotResult)) {
    return (
      <SettingsSection {...setting("vault-overview")}>
        <SettingsRow
          title={gt`Could not load Harpia Vault`}
          description={gt`Check that the connected environment supports the Harpia Vault RPCs and your session has manage-providers permission.`}
          control={
            <Button size="xs" variant="outline" onClick={refreshSnapshot}>
              <RefreshCwIcon className="size-3" aria-hidden />
              <T>Retry</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }

  if (!AsyncResult.isSuccess(snapshotResult)) {
    return (
      <SettingsSection {...setting("vault-overview")}>
        <SettingsRow
          title={gt`Loading Harpia Vault...`}
          description={gt`Reading encrypted metadata from ${{ label: environment.label }}.`}
        />
      </SettingsSection>
    );
  }

  const snapshot = snapshotResult.value;
  const backendLabel =
    snapshot.keyBackend === "env_key"
      ? gt`Environment key (HARPIA_VAULT_MASTER_KEY)`
      : snapshot.keyBackend === "os_keychain"
        ? gt`OS Keychain`
        : gt`Local key file (0600)`;

  return (
    <>
      <SettingsSection
        {...setting("vault-overview")}
        headerAction={
          <Button
            size="xs"
            variant="ghost"
            onClick={refreshSnapshot}
            aria-label={gt`Refresh vault`}
          >
            <RefreshCwIcon className="size-3" aria-hidden />
          </Button>
        }
      >
        <SettingsRow
          title={
            <span className="flex flex-wrap items-center gap-1.5">
              <KeyRoundIcon className="size-4 shrink-0 text-foreground/80" aria-hidden />
              <span>
                <T>
                  Encrypted vault on <Var>{environment.label}</Var>
                </T>
              </span>
              <Badge size="sm" variant="secondary">
                {backendLabel}
              </Badge>
              <Badge size="sm" variant={snapshot.audit.chainValid ? "success" : "destructive"}>
                {snapshot.audit.chainValid ? (
                  <>
                    <ShieldCheckIcon className="size-3" aria-hidden />
                    <T>Audit valid</T>
                  </>
                ) : (
                  <>
                    <ShieldAlertIcon className="size-3" aria-hidden />
                    <T>Audit tampered</T>
                  </>
                )}
              </Badge>
            </span>
          }
          description={gt`${{ secrets: snapshot.secrets.length }} env secrets · ${{ apiKeys: snapshot.apiKeys.length }} API keys · ${{ cliProfiles: snapshot.cliProfiles.length }} CLI profiles · Shield: ${{ mode: snapshot.shield.mode }}`}
        />
        {projectScoped ? (
          <p className="px-4 pb-3 text-xs text-muted-foreground">
            <T>
              Viewing in read-only mode because a project scope is selected. Switch the scope above
              to an environment to edit vault entries.
            </T>
          </p>
        ) : null}
      </SettingsSection>

      <VaultSecretsSection
        environmentId={environmentId}
        secrets={snapshot.secrets}
        readOnly={readOnly}
      />

      <VaultApiKeysSection
        environmentId={environmentId}
        apiKeys={snapshot.apiKeys}
        readOnly={readOnly}
      />

      <VaultCliProfilesSection
        environmentId={environmentId}
        cliProfiles={snapshot.cliProfiles}
        readOnly={readOnly}
      />

      <VaultProtectionSection
        environmentId={environmentId}
        shield={snapshot.shield}
        sudo={snapshot.sudo}
        readOnly={readOnly}
      />

      <VaultGrantsAuditSection
        environmentId={environmentId}
        grants={snapshot.grants}
        audit={snapshot.audit}
        readOnly={readOnly}
        onRefresh={refreshSnapshot}
      />
    </>
  );
}
