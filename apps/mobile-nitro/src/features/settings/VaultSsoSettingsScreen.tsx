import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@harpia/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@harpia/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type VaultCliProfileMetadata,
  type VaultPasskeyMetadata,
  type VaultPasskeyRegistrationSession,
  VaultProfileSlug,
  type VaultSsoChallenge,
  type VaultWebCredentialMetadata,
} from "@harpia/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { vaultEnvironment } from "../../state/vault.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert, prompt, promptSecrets } from "../../ui/uikit.ts";
import { isActiveVaultSsoStatus, VaultSsoChallengeCard } from "../thread/VaultSsoChallengeCard.tsx";
import { Note, SettingsPage, TextBlock } from "./controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";

function parseHttpsOrigins(raw: string): ReadonlyArray<string> {
  return raw
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function formatIsoDate(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return new Date(parsed).toLocaleDateString();
}

export function VaultSsoSettingsScreen() {
  const m = useMessages();
  const targets = useAtomValue(settingsTargetsAtom);

  return (
    <SettingsPage>
      {targets.length === 0 ? <Note>{m(msg("Select a connected environment."))}</Note> : null}
      {targets.map((target) => (
        <EnvironmentActiveSsoChallengesSection
          key={`active-sso:${target.environmentId}`}
          environmentId={target.environmentId}
          environmentLabel={target.label}
        />
      ))}
      {targets.map((target) => (
        <EnvironmentVaultSsoSection key={target.environmentId} target={target} />
      ))}
    </SettingsPage>
  );
}

function EnvironmentActiveSsoChallengesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const canRead = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  if (!canRead) return null;
  return (
    <AuthorizedActiveSsoChallengesSection
      environmentId={props.environmentId}
      environmentLabel={props.environmentLabel}
    />
  );
}

function AuthorizedActiveSsoChallengesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const challenges = useAtomValue(vaultEnvironment.ssoChallengesAtom(props.environmentId));

  const seenIds = new Set<string>();
  const activeChallenges: VaultSsoChallenge[] = [];
  for (const challenge of challenges) {
    if (!isActiveVaultSsoStatus(challenge.status)) continue;
    if (seenIds.has(challenge.id)) continue;
    seenIds.add(challenge.id);
    activeChallenges.push(challenge);
  }

  if (activeChallenges.length === 0) return null;

  return (
    <View layout={{ gap: 10 }}>
      <Text
        fontSize={13}
        fontWeight="semibold"
        color={theme.secondary}
        layout={{ paddingLeft: 4, paddingRight: 4 }}
      >
        {`${props.environmentLabel} · ${m(msg("CLI SSO Sign-In Required"))}`}
      </Text>
      {activeChallenges.map((challenge) => (
        <VaultSsoChallengeCard
          key={challenge.id}
          environmentId={props.environmentId}
          challenge={challenge}
        />
      ))}
    </View>
  );
}

function EnvironmentVaultSsoSection(props: { readonly target: SettingsTarget }) {
  const { environmentId, label } = props.target;
  const m = useMessages();
  const snapshotResult = useAtomValue(vaultEnvironment.snapshot({ environmentId, input: {} }));
  const snapshot = AsyncResult.getOrElse(snapshotResult, () => null);
  const canStartSso = useAtomValue(vaultEnvironment.startCliSsoLogin.permissionAtom(environmentId));
  const canUpsertCred = useAtomValue(
    vaultEnvironment.upsertWebCredential.permissionAtom(environmentId),
  );
  const canDeleteCred = useAtomValue(
    vaultEnvironment.deleteWebCredential.permissionAtom(environmentId),
  );
  const canStartPasskey = useAtomValue(
    vaultEnvironment.startPasskeyRegistration.permissionAtom(environmentId),
  );
  const canCancelPasskey = useAtomValue(
    vaultEnvironment.cancelPasskeyRegistration.permissionAtom(environmentId),
  );
  const canRevokePasskey = useAtomValue(
    vaultEnvironment.revokePasskey.permissionAtom(environmentId),
  );
  const canDeletePasskey = useAtomValue(
    vaultEnvironment.deletePasskey.permissionAtom(environmentId),
  );
  const canDiscoverLocal = useAtomValue(
    vaultEnvironment.discoverLocalClis.permissionAtom(environmentId),
  );
  const canUpsertProfile = useAtomValue(
    vaultEnvironment.upsertCliProfile.permissionAtom(environmentId),
  );
  const canImportLocal = canDiscoverLocal && canUpsertProfile;
  const [importingLocal, setImportingLocal] = useState(false);

  const handleImportLocalClis = async () => {
    if (!canImportLocal || importingLocal) return;
    setImportingLocal(true);
    const scanResult = await runAtomCommand(
      appAtomRegistry,
      vaultEnvironment.discoverLocalClis,
      { environmentId, input: {} },
      { reportFailure: false },
    );
    if (scanResult._tag !== "Success") {
      setImportingLocal(false);
      if (!isAtomCommandInterrupted(scanResult)) {
        await alert(
          mNow(msg("Could not scan local CLIs")),
          errorDisplayMessage(squashAtomCommandFailure(scanResult), mNow) ??
            mNow(msg("Unable to discover local CLIs.")),
        );
      }
      return;
    }

    const candidates = scanResult.value.clis.filter((cli) => !cli.alreadyImported);
    if (candidates.length === 0) {
      setImportingLocal(false);
      await alert(
        mNow(msg("Import local CLIs")),
        scanResult.value.clis.length > 0
          ? mNow(msg("All detected local CLIs on this host are already imported."))
          : mNow(msg("No local CLI configurations were found on this host.")),
      );
      return;
    }

    const names = candidates.map((cli) => cli.displayLabel).join(", ");
    const confirmed = await confirmAlert({
      title: mNow(msg("Import local CLIs")),
      message: `${mNow(msg("Import detected CLIs from this host:"))} ${names}`,
      confirmTitle: mNow(msg("Import")),
    });
    if (!confirmed) {
      setImportingLocal(false);
      return;
    }

    let importedCount = 0;
    let failedCount = 0;
    let firstError: string | null = null;
    for (const cli of candidates) {
      const saveResult = await runAtomCommand(
        appAtomRegistry,
        vaultEnvironment.upsertCliProfile,
        {
          environmentId,
          input: {
            name: VaultProfileSlug.make(cli.suggestedName),
            provider: cli.provider,
            binary: cli.binary,
            envMapping: {},
            allowedSubcommands: [],
            extraArgs: [...cli.extraArgs],
            ...(cli.sso !== undefined ? { sso: cli.sso } : {}),
            scope: "global",
            scopeKey: null,
            approvalMode: "auto",
            ...(cli.description ? { description: cli.description } : {}),
          },
        },
        { reportFailure: false },
      );
      if (saveResult._tag === "Success") {
        importedCount += 1;
      } else if (!isAtomCommandInterrupted(saveResult)) {
        failedCount += 1;
        if (firstError === null) {
          firstError = errorDisplayMessage(squashAtomCommandFailure(saveResult), mNow);
        }
      }
    }
    setImportingLocal(false);
    if (importedCount === 0 && failedCount === 0) return;
    const summary =
      failedCount > 0
        ? `${importedCount} ${mNow(msg("CLI profile(s) imported"))}, ${failedCount} ${mNow(msg("failed"))}${firstError ? `: ${firstError}` : "."}`
        : `${importedCount} ${mNow(msg("CLI profile(s) imported."))}`;
    await alert(mNow(msg("Import local CLIs")), summary);
  };

  if (snapshotResult._tag === "Failure") {
    return (
      <GroupedSection title={label}>
        <TextBlock
          title={m(msg("Could not load Vault CLI profiles"))}
          lines={[
            m(
              msg(
                "Check that this session has permission to view Vault settings on this environment.",
              ),
            ),
          ]}
          tone="danger"
        />
      </GroupedSection>
    );
  }

  if (snapshot === null) {
    return (
      <GroupedSection title={label}>
        <TextBlock lines={[m(msg("Loading Vault CLI profiles..."))]} />
      </GroupedSection>
    );
  }

  const cliProfiles = snapshot.cliProfiles;
  const webCredentials = snapshot.webCredentials ?? [];
  const passkeys = snapshot.passkeys ?? [];

  if (cliProfiles.length === 0) {
    return (
      <GroupedSection title={label}>
        <TextBlock
          title={m(msg("No CLI profiles configured"))}
          lines={[
            m(
              msg(
                "Import CLIs already configured on this host (AWS SSO, GitHub, Google Cloud, and more) or add a profile in web or desktop Settings.",
              ),
            ),
          ]}
        />
        {canImportLocal ? (
          <View layout={{ padding: 12 }}>
            <Button
              label={
                importingLocal ? m(msg("Scanning local CLIs...")) : m(msg("Import local CLIs"))
              }
              disabled={importingLocal}
              onPress={() => void handleImportLocalClis()}
            />
          </View>
        ) : null}
      </GroupedSection>
    );
  }

  return (
    <View layout={{ gap: 20 }}>
      {canImportLocal ? (
        <GroupedSection title={label}>
          <View layout={{ padding: 12 }}>
            <Button
              label={
                importingLocal ? m(msg("Scanning local CLIs...")) : m(msg("Import local CLIs"))
              }
              disabled={importingLocal}
              onPress={() => void handleImportLocalClis()}
            />
          </View>
        </GroupedSection>
      ) : null}
      {cliProfiles.map((profile) => {
        const credential = webCredentials.find((entry) => entry.profileId === profile.id) ?? null;
        const profilePasskeys = passkeys.filter((entry) => entry.profileId === profile.id);
        return (
          <CliProfileVaultCard
            key={profile.id}
            environmentId={environmentId}
            environmentLabel={label}
            profile={profile}
            credential={credential}
            passkeys={profilePasskeys}
            permissions={{
              canStartSso,
              canUpsertCred,
              canDeleteCred,
              canStartPasskey,
              canCancelPasskey,
              canRevokePasskey,
              canDeletePasskey,
            }}
          />
        );
      })}
    </View>
  );
}

interface VaultSsoPermissions {
  readonly canStartSso: boolean;
  readonly canUpsertCred: boolean;
  readonly canDeleteCred: boolean;
  readonly canStartPasskey: boolean;
  readonly canCancelPasskey: boolean;
  readonly canRevokePasskey: boolean;
  readonly canDeletePasskey: boolean;
}

function CliProfileVaultCard(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly profile: VaultCliProfileMetadata;
  readonly credential: VaultWebCredentialMetadata | null;
  readonly passkeys: ReadonlyArray<VaultPasskeyMetadata>;
  readonly permissions: VaultSsoPermissions;
}) {
  const { environmentId, environmentLabel, profile, credential, passkeys, permissions } = props;
  const theme = useTheme();
  const m = useMessages();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [registration, setRegistration] = useState<VaultPasskeyRegistrationSession | null>(null);

  const allowedOrigins = credential?.allowedAuthOrigins ?? profile.sso?.allowedAuthOrigins ?? [];

  const handleStartSsoLogin = async () => {
    if (!permissions.canStartSso || busy !== null) return;
    setBusy("sso-login");
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      vaultEnvironment.startCliSsoLogin,
      { environmentId, input: { profileId: profile.id } },
      { reportFailure: false },
    );
    setBusy(null);
    if (result._tag === "Success") {
      alert(
        profile.name,
        mNow(
          msg(
            "SSO login started. Approve or complete the challenge from the banner when it appears.",
          ),
        ),
      );
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ||
          mNow(msg("Could not start SSO login.")),
      );
    }
  };

  const handleEditWebCredentials = async () => {
    if (!permissions.canUpsertCred || busy !== null) return;
    const defaultOrigins = allowedOrigins.join(", ");
    const values = await promptSecrets({
      title: mNow(msg`Web credentials (${{ profile: profile.name }})`),
      message: mNow(
        msg(
          "Values are write-only and encrypted on the host. Leave password empty to keep an existing password.",
        ),
      ),
      fields: [
        {
          label: mNow(msg("Username or email")),
          placeholder: credential?.username ?? mNow(msg("Username or email")),
          secure: false,
        },
        {
          label: mNow(msg("Password")),
          placeholder: credential?.hasPassword
            ? mNow(msg("Leave blank to keep existing password"))
            : mNow(msg("Password")),
          secure: true,
        },
        {
          label: mNow(msg("TOTP secret (optional)")),
          placeholder: credential?.hasTotp
            ? mNow(msg("Leave blank to keep existing TOTP"))
            : mNow(msg("Base32 TOTP secret (optional)")),
          secure: true,
        },
        {
          label: mNow(msg("Allowed HTTPS origins")),
          placeholder: defaultOrigins || "https://example.awsapps.com",
          secure: false,
        },
      ],
      confirmText: mNow(msg("Save securely")),
    });
    if (values === undefined) return;

    const username = (values[0] ?? "").trim() || credential?.username || "";
    const password = (values[1] ?? "").trim();
    const totpSecret = (values[2] ?? "").trim();
    const originsText = (values[3] ?? "").trim() || defaultOrigins;
    const parsedOrigins = parseHttpsOrigins(originsText);

    if (username.length === 0) {
      setError(mNow(msg("Username or email is required.")));
      return;
    }
    if (
      parsedOrigins.length === 0 ||
      parsedOrigins.some((origin) => !origin.startsWith("https://"))
    ) {
      setError(mNow(msg("Enter at least one valid https:// origin.")));
      return;
    }

    setBusy("upsert-cred");
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      vaultEnvironment.upsertWebCredential,
      {
        environmentId,
        input: {
          profileId: profile.id,
          username,
          ...(password.length > 0 ? { password } : {}),
          ...(totpSecret.length > 0 ? { totpSecret } : {}),
          allowedAuthOrigins: parsedOrigins,
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    setBusy(null);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ||
          mNow(msg("Could not save web credentials.")),
      );
    }
  };

  const handleDeleteWebCredentials = async () => {
    if (!permissions.canDeleteCred || busy !== null) return;
    const confirmed = await confirmAlert({
      title: mNow(msg("Delete web credentials?")),
      message: mNow(msg`Remove sealed web credentials for ${{ profile: profile.name }}?`),
      confirmTitle: mNow(msg("Delete")),
      destructive: true,
    });
    if (!confirmed) return;

    setBusy("delete-cred");
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      vaultEnvironment.deleteWebCredential,
      { environmentId, input: { profileId: profile.id } },
      { reportFailure: false },
    );
    setBusy(null);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ||
          mNow(msg("Could not delete web credentials.")),
      );
    }
  };

  const handleStartPasskeyRegistration = async () => {
    if (!permissions.canStartPasskey || busy !== null) return;
    const registrationUrl = await prompt({
      title: mNow(msg("IdP passkey registration URL")),
      initialValue: profile.sso?.registrationUrl ?? allowedOrigins[0] ?? "https://",
      confirmText: mNow(msg("Start")),
    });
    const trimmedUrl = registrationUrl?.trim() ?? "";
    if (trimmedUrl.length === 0) return;

    setBusy("register-passkey");
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      vaultEnvironment.startPasskeyRegistration,
      {
        environmentId,
        input: {
          profileId: profile.id,
          registrationUrl: trimmedUrl,
          useSealedCredentials: credential !== null,
        },
      },
      { reportFailure: false },
    );
    setBusy(null);
    if (result._tag === "Success") {
      setRegistration(result.value);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ||
          mNow(msg("Could not start passkey registration.")),
      );
    }
  };

  const handleCancelPasskeyRegistration = async () => {
    if (!registration || !permissions.canCancelPasskey || busy !== null) return;
    setBusy("cancel-passkey");
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      vaultEnvironment.cancelPasskeyRegistration,
      { environmentId, input: { id: registration.id } },
      { reportFailure: false },
    );
    setBusy(null);
    if (result._tag === "Success") {
      setRegistration(null);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ||
          mNow(msg("Could not cancel passkey registration.")),
      );
    }
  };

  const handleRevokePasskey = async (passkey: VaultPasskeyMetadata) => {
    if (!permissions.canRevokePasskey || busy !== null) return;
    const confirmed = await confirmAlert({
      title: mNow(msg("Revoke passkey?")),
      message: mNow(msg`Revoke passkey for ${{ rpId: passkey.rpId }}?`),
      confirmTitle: mNow(msg("Revoke")),
      destructive: true,
    });
    if (!confirmed) return;

    setBusy(`revoke:${passkey.id}`);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      vaultEnvironment.revokePasskey,
      { environmentId, input: { id: passkey.id } },
      { reportFailure: false },
    );
    setBusy(null);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ||
          mNow(msg("Could not revoke passkey.")),
      );
    }
  };

  const handleDeletePasskey = async (passkey: VaultPasskeyMetadata) => {
    if (!permissions.canDeletePasskey || busy !== null) return;
    const confirmed = await confirmAlert({
      title: mNow(msg("Delete passkey?")),
      message: mNow(msg`Permanently delete passkey for ${{ rpId: passkey.rpId }}?`),
      confirmTitle: mNow(msg("Delete")),
      destructive: true,
    });
    if (!confirmed) return;

    setBusy(`delete:${passkey.id}`);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      vaultEnvironment.deletePasskey,
      { environmentId, input: { id: passkey.id } },
      { reportFailure: false },
    );
    setBusy(null);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ||
          mNow(msg("Could not delete passkey.")),
      );
    }
  };

  const registrationActive =
    registration !== null &&
    (registration.status === "pending" || registration.status === "awaiting_ceremony");

  return (
    <GroupedSection title={`${environmentLabel} · ${profile.name}`}>
      <TextBlock
        title={`${profile.name} (${profile.provider})`}
        lines={[
          m(msg`Binary: ${{ binary: profile.binary }}`),
          profile.sso?.authMode === "sso_device_flow"
            ? m(msg("SSO mode: Device flow"))
            : m(msg("SSO mode: Standard")),
          allowedOrigins.length > 0
            ? m(msg`Allowed origins: ${{ origins: allowedOrigins.join(", ") }}`)
            : m(msg("Allowed origins: None configured")),
        ]}
      />
      {profile.sso?.authMode === "sso_device_flow" ? (
        <View
          layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}
        >
          <Button
            label={
              busy === "sso-login" ? m(msg("Starting SSO Login...")) : m(msg("Start SSO Login"))
            }
            icon="person.badge.key"
            tone="primary"
            fullWidth
            disabled={!permissions.canStartSso || busy !== null}
            onPress={() => void handleStartSsoLogin()}
          />
        </View>
      ) : null}

      <TextBlock
        title={m(msg("Sealed Web Credentials"))}
        lines={
          credential !== null
            ? [
                m(msg`Username: ${{ username: credential.username }}`),
                credential.hasPassword
                  ? m(msg("Password: Configured (write-only)"))
                  : m(msg("Password: Not set")),
                credential.hasTotp
                  ? m(msg("TOTP: Configured (write-only)"))
                  : m(msg("TOTP: Not set")),
              ]
            : [m(msg("No sealed web credentials configured for this profile."))]
        }
      />
      <View
        layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}
      >
        <Button
          label={
            credential !== null ? m(msg("Update Web Credentials")) : m(msg("Set Web Credentials"))
          }
          icon="lock"
          tone="secondary"
          fullWidth
          disabled={!permissions.canUpsertCred || busy !== null}
          onPress={() => void handleEditWebCredentials()}
        />
        {credential !== null ? (
          <Button
            label={m(msg("Delete Web Credentials"))}
            tone="danger"
            fullWidth
            disabled={!permissions.canDeleteCred || busy !== null}
            onPress={() => void handleDeleteWebCredentials()}
          />
        ) : null}
      </View>

      <TextBlock
        title={m(msg("Software FIDO2 Passkeys"))}
        lines={
          passkeys.length === 0
            ? [m(msg("No passkeys enrolled for this profile."))]
            : [m(msg`${{ count: String(passkeys.length) }} enrolled passkey(s)`)]
        }
      />
      {passkeys.map((passkey) => {
        const isRevoked = passkey.revokedAt !== null;
        return (
          <View
            key={passkey.id}
            layout={{
              gap: 8,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 12,
              paddingBottom: 12,
            }}
          >
            <View layout={{ gap: 2 }}>
              <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                {passkey.label ? `${passkey.label} (${passkey.rpId})` : passkey.rpId}
              </Text>
              <Text fontSize={13} color={theme.muted}>
                {m(
                  msg`ID: ${{ id: passkey.credentialIdB64Url.slice(0, 14) }} · Counter: ${{ counter: String(passkey.signCounter) }} · Created: ${{ date: formatIsoDate(passkey.createdAt) }}`,
                )}
              </Text>
              {isRevoked ? (
                <Text fontSize={12} fontWeight="medium" color={theme.danger}>
                  {m(msg("Revoked"))}
                </Text>
              ) : null}
            </View>
            <View layout={{ flexDirection: "row", gap: 8 }}>
              {!isRevoked ? (
                <View layout={{ flex: 1 }}>
                  <Button
                    label={m(msg("Revoke"))}
                    tone="secondary"
                    compact
                    fullWidth
                    disabled={!permissions.canRevokePasskey || busy !== null}
                    onPress={() => void handleRevokePasskey(passkey)}
                  />
                </View>
              ) : null}
              <View layout={{ flex: 1 }}>
                <Button
                  label={m(msg("Delete"))}
                  tone="danger"
                  compact
                  fullWidth
                  disabled={!permissions.canDeletePasskey || busy !== null}
                  onPress={() => void handleDeletePasskey(passkey)}
                />
              </View>
            </View>
          </View>
        );
      })}
      {registration !== null ? (
        <TextBlock
          title={m(msg("Passkey Registration Ceremony"))}
          lines={[
            m(msg`Status: ${{ status: registration.status }}`),
            registration.errorMessage ?? registration.registrationUrl,
          ]}
          {...(registration.status === "failed" ? { tone: "danger" as const } : {})}
        />
      ) : null}
      <View
        layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}
      >
        <Button
          label={
            busy === "register-passkey"
              ? m(msg("Starting Registration..."))
              : m(msg("Register Passkey with IdP"))
          }
          icon="key.fill"
          tone="secondary"
          fullWidth
          disabled={!permissions.canStartPasskey || busy !== null}
          onPress={() => void handleStartPasskeyRegistration()}
        />
        {registrationActive ? (
          <Button
            label={m(msg("Cancel Registration"))}
            tone="text"
            fullWidth
            disabled={!permissions.canCancelPasskey || busy !== null}
            onPress={() => void handleCancelPasskeyRegistration()}
          />
        ) : null}
      </View>

      {error !== null ? <TextBlock lines={[error]} tone="danger" /> : null}
    </GroupedSection>
  );
}
