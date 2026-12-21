import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@harpia/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@harpia/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type VaultCliProfileMetadata,
  type VaultDiscoveredLocalCli,
  type VaultPasskeyId,
  type VaultPasskeyMetadata,
  type VaultPasskeyRegistrationSession,
  VaultProfileSlug,
  type VaultWebCredentialMetadata,
} from "@harpia/contracts";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { vaultEnvironment } from "../../state/vault";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

const KEY_SYMBOL: AppSymbolName = { ios: "key", android: "lock" };
const LOGIN_SYMBOL: AppSymbolName = { ios: "person.badge.key", android: "lock" };

function parseOriginLines(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function findInvalidHttpsOrigin(origins: ReadonlyArray<string>): string | null {
  for (const raw of origins) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "https:") return raw;
    } catch {
      return raw;
    }
  }
  return null;
}

function truncateCredentialId(id: string): string {
  return id.length <= 16 ? id : `${id.slice(0, 8)}...${id.slice(-6)}`;
}

export function VaultSsoSettingsScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const permittedEnvironments = useEnvironmentsWithScope(selectedTargets, AuthProvidersManageScope);
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt`Vault CLI & Passkeys`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <SettingsSection key={environment.environmentId} title={environment.label}>
              {!permittedEnvironments.has(environment.environmentId) ? (
                <View className="gap-1 p-4">
                  <Text className="text-base text-foreground">
                    <T>Limited permissions</T>
                  </Text>
                  <Text className="text-sm text-foreground-muted">
                    {gt`This session cannot view or manage ${{ environment: environment.label }}'s Vault CLI profiles and passkeys.`}
                  </Text>
                </View>
              ) : (
                <EnvironmentVaultSsoSection environment={environment} />
              )}
            </SettingsSection>
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentVaultSsoSection(props: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const environmentId = props.environment.environmentId;
  const snapshotQuery = useEnvironmentQuery(
    vaultEnvironment.snapshot({ environmentId, input: {} }),
  );
  const canDiscoverLocal = useAtomValue(
    vaultEnvironment.discoverLocalClis.permissionAtom(environmentId),
  );
  const canUpsertProfile = useAtomValue(
    vaultEnvironment.upsertCliProfile.permissionAtom(environmentId),
  );
  const canImportLocal = canDiscoverLocal && canUpsertProfile;
  const discoverCmd = useAtomCommand(vaultEnvironment.discoverLocalClis, {
    label: "discover local CLIs",
    reportFailure: false,
  });
  const upsertProfileCmd = useAtomCommand(vaultEnvironment.upsertCliProfile, {
    label: "import local CLI profile",
    reportFailure: false,
  });

  const [importOpen, setImportOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<ReadonlyArray<VaultDiscoveredLocalCli>>([]);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [importFeedback, setImportFeedback] = useState<string | null>(null);

  const handleOpenImport = async () => {
    if (!canImportLocal || scanning || importingId !== null) return;
    setImportOpen(true);
    setScanning(true);
    setDiscovered([]);
    setScanError(null);
    setImportFeedback(null);
    const result = await discoverCmd({ environmentId, input: {} });
    setScanning(false);
    if (result._tag === "Success") {
      setDiscovered(result.value.clis);
    } else if (!isAtomCommandInterrupted(result)) {
      setScanError(errorDisplayMessage(squashAtomCommandFailure(result)));
    }
  };

  const handleImportOne = async (cli: VaultDiscoveredLocalCli) => {
    if (!canImportLocal || importingId !== null) return;
    setImportingId(cli.id);
    setScanError(null);
    setImportFeedback(null);
    const result = await upsertProfileCmd({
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
    });
    setImportingId(null);
    if (result._tag === "Success") {
      setImportFeedback(gt`Imported ${{ name: result.value.name }}.`);
      setDiscovered((prev) =>
        prev.map((item) => (item.id === cli.id ? { ...item, alreadyImported: true } : item)),
      );
    } else if (!isAtomCommandInterrupted(result)) {
      setScanError(errorDisplayMessage(squashAtomCommandFailure(result)));
    }
  };

  if (snapshotQuery.data === null && snapshotQuery.isPending) {
    return (
      <View className="items-center justify-center py-8">
        <AppActivityIndicator />
      </View>
    );
  }

  if (snapshotQuery.error && snapshotQuery.data === null) {
    return (
      <View className="gap-3 p-4">
        <Notice tone="danger" icon="exclamationmark.circle" message={snapshotQuery.error} />
        <Button label={gt`Retry`} tone="secondary" size="compact" onPress={snapshotQuery.refresh} />
      </View>
    );
  }

  const snapshot = snapshotQuery.data;
  const profiles = snapshot?.cliProfiles ?? [];
  const webCredentials = snapshot?.webCredentials ?? [];
  const passkeys = snapshot?.passkeys ?? [];

  return (
    <View>
      {canImportLocal ? (
        <View className="flex-row items-center justify-end px-4 pt-3 pb-1">
          <Button
            label={gt`Import local CLIs`}
            tone="secondary"
            size="compact"
            disabled={scanning || importingId !== null}
            onPress={() => void handleOpenImport()}
          />
        </View>
      ) : null}

      {importOpen ? (
        <View className="mx-4 mb-3 gap-3 rounded-xl border border-border bg-card p-3.5">
          <View className="flex-row items-center justify-between gap-2">
            <View className="flex-1 gap-0.5">
              <Text className="font-harpia-medium text-sm text-foreground">
                <T>Import local CLIs</T>
              </Text>
              <Text className="text-xs text-foreground-muted">
                <T>Import CLIs already logged in on this host with SSO settings pre-filled.</T>
              </Text>
            </View>
            <Button
              label={gt`Done`}
              tone="secondary"
              size="compact"
              disabled={importingId !== null}
              onPress={() => setImportOpen(false)}
            />
          </View>

          {scanning ? (
            <View className="items-center py-4">
              <AppActivityIndicator />
            </View>
          ) : discovered.length === 0 && scanError === null ? (
            <Text className="text-xs text-foreground-muted">
              <T>No local CLI configurations found on this host.</T>
            </Text>
          ) : (
            discovered.map((cli) => (
              <View
                key={cli.id}
                className="flex-row items-center justify-between gap-2 rounded-lg border border-border p-3"
              >
                <View className="flex-1 gap-0.5">
                  <Text className="font-harpia-medium text-sm text-foreground">
                    {cli.displayLabel}
                  </Text>
                  {cli.accountLabel ? (
                    <Text className="text-xs text-foreground-muted">{cli.accountLabel}</Text>
                  ) : null}
                </View>
                <Button
                  label={
                    cli.alreadyImported
                      ? gt`Imported`
                      : importingId === cli.id
                        ? gt`Importing...`
                        : gt`Import`
                  }
                  tone={cli.alreadyImported ? "secondary" : "primary"}
                  size="compact"
                  disabled={cli.alreadyImported || importingId !== null}
                  onPress={() => void handleImportOne(cli)}
                />
              </View>
            ))
          )}
          {importFeedback !== null ? (
            <Notice tone="default" icon="checkmark.circle" message={importFeedback} />
          ) : null}
          {scanError !== null ? (
            <Notice tone="danger" icon="exclamationmark.circle" message={scanError} />
          ) : null}
        </View>
      ) : null}

      {profiles.length === 0 ? (
        <View className="gap-2 p-4">
          <Text className="font-harpia-medium text-sm text-foreground">
            <T>No CLI Vault profiles configured.</T>
          </Text>
          <Text className="text-xs text-foreground-muted">
            <T>
              Import CLIs already configured on this host (such as AWS SSO, GitHub, or Google Cloud)
              or create one in web or desktop Vault Settings.
            </T>
          </Text>
        </View>
      ) : (
        profiles.map((profile, index) => (
          <VaultCliProfileCard
            key={profile.id}
            environmentId={environmentId}
            profile={profile}
            webCredential={webCredentials.find((credential) => credential.profileId === profile.id)}
            passkeys={passkeys.filter((passkey) => passkey.profileId === profile.id)}
            divider={index > 0}
          />
        ))
      )}
    </View>
  );
}

function VaultCliProfileCard(props: {
  readonly environmentId: EnvironmentId;
  readonly profile: VaultCliProfileMetadata;
  readonly webCredential: VaultWebCredentialMetadata | undefined;
  readonly passkeys: ReadonlyArray<VaultPasskeyMetadata>;
  readonly divider: boolean;
}) {
  const { environmentId, profile, webCredential, passkeys, divider } = props;
  const gt = useGT();

  const canStartSso = useAtomValue(vaultEnvironment.startCliSsoLogin.permissionAtom(environmentId));
  const canUpsertCredential = useAtomValue(
    vaultEnvironment.upsertWebCredential.permissionAtom(environmentId),
  );
  const canDeleteCredential = useAtomValue(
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

  const startSsoCmd = useAtomCommand(vaultEnvironment.startCliSsoLogin, {
    label: "start vault CLI SSO login",
    reportFailure: false,
  });

  const [expanded, setExpanded] = useState(false);
  const [startingSso, setStartingSso] = useState(false);
  const [ssoFeedback, setSsoFeedback] = useState<string | null>(null);
  const [ssoError, setSsoError] = useState<string | null>(null);

  const isSsoEnabled = profile.sso?.authMode === "sso_device_flow";
  const activePasskeyCount = passkeys.filter((passkey) => passkey.revokedAt === null).length;

  const handleStartSsoLogin = async () => {
    if (!canStartSso || startingSso) return;
    setStartingSso(true);
    setSsoFeedback(null);
    setSsoError(null);
    const result = await startSsoCmd({
      environmentId,
      input: { profileId: profile.id },
    });
    setStartingSso(false);
    if (result._tag === "Success") {
      setSsoFeedback(
        result.value.userCode
          ? gt`SSO login started. Device code: ${{ code: result.value.userCode }}`
          : gt`SSO login started. Follow the active SSO challenge banner to finish signing in.`,
      );
    } else if (!isAtomCommandInterrupted(result)) {
      setSsoError(errorDisplayMessage(squashAtomCommandFailure(result)));
    }
  };

  return (
    <View className={cn("gap-3 p-4", divider && "border-t border-border")}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((current) => !current)}
        className="flex-row items-start justify-between gap-2 active:opacity-75"
      >
        <View className="min-w-0 flex-1 gap-1.5">
          <View className="flex-row flex-wrap items-center gap-1.5">
            <Text className="font-mono text-sm font-semibold text-foreground">{profile.name}</Text>
            <View className="rounded-full border border-border bg-subtle px-2 py-0.5">
              <Text className="font-mono text-2xs text-foreground-muted">{profile.provider}</Text>
            </View>
            {isSsoEnabled ? (
              <View className="rounded-full border border-primary/30 bg-primary/15 px-2 py-0.5">
                <Text className="font-harpia-medium text-2xs text-primary-text">
                  <T>SSO Device Flow</T>
                </Text>
              </View>
            ) : null}
          </View>
          <View className="flex-row flex-wrap items-center gap-1.5">
            {webCredential !== undefined || profile.hasWebCredential ? (
              <View className="rounded-full border border-adaptive-emerald-600-400/30 bg-adaptive-emerald-600-400/15 px-2 py-0.5">
                <Text className="font-harpia-medium text-2xs text-adaptive-emerald-600-400">
                  <T>Web credentials</T>
                </Text>
              </View>
            ) : null}
            {activePasskeyCount > 0 ? (
              <View className="rounded-full border border-adaptive-emerald-600-400/30 bg-adaptive-emerald-600-400/15 px-2 py-0.5">
                <Text className="font-harpia-medium text-2xs text-adaptive-emerald-600-400">
                  <T>
                    <Var>{activePasskeyCount}</Var> passkeys
                  </T>
                </Text>
              </View>
            ) : null}
            <Text className="font-mono text-xs text-foreground-muted">{profile.binary}</Text>
          </View>
        </View>
        <View className="pt-1">
          <SymbolView
            name={expanded ? "chevron.down" : "chevron.right"}
            size={14}
            tintColorClassName="accent-icon-muted"
          />
        </View>
      </Pressable>

      {isSsoEnabled && canStartSso ? (
        <Button
          label={startingSso ? gt`Starting...` : gt`Start SSO Login`}
          icon={LOGIN_SYMBOL}
          tone="secondary"
          size="compact"
          loading={startingSso}
          onPress={() => void handleStartSsoLogin()}
        />
      ) : null}

      {ssoFeedback ? <Notice icon="checkmark.circle" message={ssoFeedback} /> : null}
      {ssoError ? <Notice tone="danger" icon="exclamationmark.circle" message={ssoError} /> : null}

      {expanded ? (
        <View className="gap-5 pt-1">
          <WebCredentialsSection
            environmentId={environmentId}
            profile={profile}
            webCredential={webCredential}
            canUpsert={canUpsertCredential}
            canDelete={canDeleteCredential}
          />
          <PasskeysSection
            environmentId={environmentId}
            profile={profile}
            passkeys={passkeys}
            hasWebCredential={webCredential !== undefined || profile.hasWebCredential === true}
            canStart={canStartPasskey}
            canCancel={canCancelPasskey}
            canRevoke={canRevokePasskey}
            canDelete={canDeletePasskey}
          />
        </View>
      ) : null}
    </View>
  );
}

function WebCredentialsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly profile: VaultCliProfileMetadata;
  readonly webCredential: VaultWebCredentialMetadata | undefined;
  readonly canUpsert: boolean;
  readonly canDelete: boolean;
}) {
  const { environmentId, profile, webCredential, canUpsert, canDelete } = props;
  const gt = useGT();
  const upsertCmd = useAtomCommand(vaultEnvironment.upsertWebCredential, {
    label: "save vault web credential",
    reportFailure: false,
  });
  const deleteCmd = useAtomCommand(vaultEnvironment.deleteWebCredential, {
    label: "delete vault web credential",
    reportFailure: false,
  });

  const [username, setUsername] = useState(webCredential?.username ?? "");
  const [password, setPassword] = useState("");
  const [totpSecret, setTotpSecret] = useState("");
  const [originsText, setOriginsText] = useState(
    (webCredential?.allowedAuthOrigins ?? profile.sso?.allowedAuthOrigins ?? []).join("\n"),
  );
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const handleSave = async () => {
    if (!canUpsert || saving) return;
    setError(null);
    setStatusMessage(null);
    const trimmedUser = username.trim();
    if (!trimmedUser) {
      setError(gt`Username or email is required.`);
      return;
    }
    const origins = parseOriginLines(originsText);
    if (origins.length === 0) {
      setError(gt`At least one HTTPS allowed auth origin is required.`);
      return;
    }
    const invalidOrigin = findInvalidHttpsOrigin(origins);
    if (invalidOrigin !== null) {
      setError(gt`Invalid HTTPS origin: ${{ origin: invalidOrigin }}`);
      return;
    }
    if (webCredential === undefined && password.trim().length === 0) {
      setError(gt`Password is required when saving new web credentials.`);
      return;
    }

    setSaving(true);
    const result = await upsertCmd({
      environmentId,
      input: {
        profileId: profile.id,
        username: trimmedUser,
        ...(password.trim().length > 0 ? { password } : {}),
        ...(totpSecret.trim().length > 0 ? { totpSecret: totpSecret.trim() } : {}),
        allowedAuthOrigins: origins,
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setPassword("");
      setTotpSecret("");
      setStatusMessage(gt`Sealed web credentials saved.`);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(errorDisplayMessage(squashAtomCommandFailure(result)));
    }
  };

  const handleDelete = () => {
    if (!canDelete || deleting || webCredential === undefined) return;
    Dialog.confirm({
      title: gt`Delete web credentials`,
      message: gt`Remove sealed web credentials for ${{ name: profile.name }}?`,
      confirmText: gt`Delete`,
      destructive: true,
      onConfirm: () => {
        setDeleting(true);
        setError(null);
        setStatusMessage(null);
        void deleteCmd({
          environmentId,
          input: { profileId: profile.id },
        }).then((result) => {
          setDeleting(false);
          if (result._tag === "Success") {
            setUsername("");
            setPassword("");
            setTotpSecret("");
            setStatusMessage(gt`Web credentials removed.`);
          } else if (!isAtomCommandInterrupted(result)) {
            setError(errorDisplayMessage(squashAtomCommandFailure(result)));
          }
        });
      },
    });
  };

  return (
    <View className="gap-3 rounded-2xl border border-border bg-card p-3.5">
      <View className="gap-0.5">
        <Text className="font-harpia-bold text-sm text-foreground">
          <T>Sealed Web Credentials</T>
        </Text>
        <Text className="text-xs text-foreground-muted">
          <T>Write-only credentials encrypted on the server for 1-click SSO auto-login.</T>
        </Text>
      </View>

      {webCredential !== undefined ? (
        <View className="flex-row flex-wrap items-center gap-1.5">
          <Text className="font-mono text-xs text-foreground-muted">{webCredential.username}</Text>
          {webCredential.hasPassword ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="text-2xs text-foreground-muted">
                <T>Password saved</T>
              </Text>
            </View>
          ) : null}
          {webCredential.hasTotp ? (
            <View className="rounded-full bg-subtle px-2 py-0.5">
              <Text className="text-2xs text-foreground-muted">
                <T>TOTP saved</T>
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      <View className="gap-2">
        <Text className="font-harpia-medium text-xs text-foreground-muted">
          <T>Username or email</T>
        </Text>
        <TextInput
          value={username}
          onChangeText={setUsername}
          placeholder={gt`name@example.com`}
          editable={canUpsert && !saving}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
        />
      </View>

      <View className="gap-2">
        <Text className="font-harpia-medium text-xs text-foreground-muted">
          {webCredential?.hasPassword ? gt`New password (leave blank to keep)` : gt`Password`}
        </Text>
        <SecretTextInput
          secret
          accessibilityLabel={
            webCredential?.hasPassword ? gt`New password (leave blank to keep)` : gt`Password`
          }
          value={password}
          onChangeText={setPassword}
          placeholder={webCredential?.hasPassword ? gt`Unchanged` : gt`Enter password`}
          editable={canUpsert && !saving}
          onSubmitEditing={() => void handleSave()}
        />
      </View>

      <View className="gap-2">
        <Text className="font-harpia-medium text-xs text-foreground-muted">
          {webCredential?.hasTotp
            ? gt`New TOTP secret (optional, leave blank to keep)`
            : gt`TOTP secret (optional)`}
        </Text>
        <SecretTextInput
          secret
          accessibilityLabel={
            webCredential?.hasTotp
              ? gt`New TOTP secret (optional, leave blank to keep)`
              : gt`TOTP secret (optional)`
          }
          value={totpSecret}
          onChangeText={setTotpSecret}
          placeholder={gt`Base32 secret`}
          editable={canUpsert && !saving}
          onSubmitEditing={() => void handleSave()}
        />
      </View>

      <View className="gap-2">
        <Text className="font-harpia-medium text-xs text-foreground-muted">
          <T>Allowed HTTPS auth origins (one per line)</T>
        </Text>
        <TextInput
          value={originsText}
          onChangeText={setOriginsText}
          placeholder={gt`https://device.sso.us-east-1.amazonaws.com`}
          editable={canUpsert && !saving}
          autoCapitalize="none"
          autoCorrect={false}
          multiline
          numberOfLines={3}
          textAlignVertical="top"
        />
      </View>

      {error ? <Notice tone="danger" icon="exclamationmark.circle" message={error} /> : null}
      {statusMessage ? <Notice icon="checkmark.circle" message={statusMessage} /> : null}

      <View className="flex-row flex-wrap items-center gap-2">
        <Button
          label={saving ? gt`Saving...` : gt`Save Credentials`}
          tone="primary"
          size="compact"
          loading={saving}
          disabled={!canUpsert || deleting}
          onPress={() => void handleSave()}
        />
        {webCredential !== undefined && canDelete ? (
          <Button
            label={gt`Delete`}
            icon="trash"
            tone="danger"
            size="compact"
            loading={deleting}
            disabled={saving}
            onPress={handleDelete}
          />
        ) : null}
      </View>
    </View>
  );
}

function PasskeysSection(props: {
  readonly environmentId: EnvironmentId;
  readonly profile: VaultCliProfileMetadata;
  readonly passkeys: ReadonlyArray<VaultPasskeyMetadata>;
  readonly hasWebCredential: boolean;
  readonly canStart: boolean;
  readonly canCancel: boolean;
  readonly canRevoke: boolean;
  readonly canDelete: boolean;
}) {
  const {
    environmentId,
    profile,
    passkeys,
    hasWebCredential,
    canStart,
    canCancel,
    canRevoke,
    canDelete,
  } = props;
  const gt = useGT();

  const startRegCmd = useAtomCommand(vaultEnvironment.startPasskeyRegistration, {
    label: "start vault passkey registration",
    reportFailure: false,
  });
  const cancelRegCmd = useAtomCommand(vaultEnvironment.cancelPasskeyRegistration, {
    label: "cancel vault passkey registration",
    reportFailure: false,
  });
  const revokeCmd = useAtomCommand(vaultEnvironment.revokePasskey, {
    label: "revoke vault passkey",
    reportFailure: false,
  });
  const deleteCmd = useAtomCommand(vaultEnvironment.deletePasskey, {
    label: "delete vault passkey",
    reportFailure: false,
  });

  const [registrationUrl, setRegistrationUrl] = useState(profile.sso?.registrationUrl ?? "");
  const [label, setLabel] = useState("");
  const [useSealedCredentials, setUseSealedCredentials] = useState(hasWebCredential);
  const [activeSession, setActiveSession] = useState<VaultPasskeyRegistrationSession | null>(null);
  const [startingReg, setStartingReg] = useState(false);
  const [cancellingReg, setCancellingReg] = useState(false);
  const [busyPasskeyId, setBusyPasskeyId] = useState<VaultPasskeyId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const handleStartRegistration = async () => {
    if (!canStart || startingReg) return;
    setError(null);
    setStatusMessage(null);
    const trimmedUrl = registrationUrl.trim();
    const invalid = findInvalidHttpsOrigin([trimmedUrl]);
    if (!trimmedUrl || invalid !== null) {
      setError(gt`Enter a valid HTTPS passkey registration URL.`);
      return;
    }
    setStartingReg(true);
    const result = await startRegCmd({
      environmentId,
      input: {
        profileId: profile.id,
        registrationUrl: trimmedUrl,
        ...(label.trim().length > 0 ? { label: label.trim() } : {}),
        useSealedCredentials: hasWebCredential && useSealedCredentials,
      },
    });
    setStartingReg(false);
    if (result._tag === "Success") {
      setActiveSession(result.value);
      if (result.value.status === "completed") {
        setLabel("");
        setStatusMessage(gt`Passkey registered with identity provider.`);
      } else if (result.value.status === "failed") {
        setError(result.value.errorMessage ?? gt`Passkey registration failed.`);
      } else {
        setStatusMessage(gt`Passkey registration ceremony started.`);
      }
    } else if (!isAtomCommandInterrupted(result)) {
      setError(errorDisplayMessage(squashAtomCommandFailure(result)));
    }
  };

  const handleCancelRegistration = async () => {
    if (!canCancel || activeSession === null || cancellingReg) return;
    setCancellingReg(true);
    setError(null);
    const result = await cancelRegCmd({
      environmentId,
      input: { id: activeSession.id },
    });
    setCancellingReg(false);
    if (result._tag === "Success") {
      setActiveSession(null);
      setStatusMessage(gt`Passkey registration cancelled.`);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(errorDisplayMessage(squashAtomCommandFailure(result)));
    }
  };

  const handleRevoke = async (passkey: VaultPasskeyMetadata) => {
    if (!canRevoke || busyPasskeyId !== null) return;
    setBusyPasskeyId(passkey.id);
    setError(null);
    const result = await revokeCmd({
      environmentId,
      input: { id: passkey.id },
    });
    setBusyPasskeyId(null);
    if (result._tag === "Success") {
      setStatusMessage(gt`Passkey revoked.`);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(errorDisplayMessage(squashAtomCommandFailure(result)));
    }
  };

  const handleDelete = (passkey: VaultPasskeyMetadata) => {
    if (!canDelete || busyPasskeyId !== null) return;
    Dialog.confirm({
      title: gt`Delete passkey`,
      message: gt`Permanently delete passkey for ${{ rpId: passkey.rpId }}?`,
      confirmText: gt`Delete`,
      destructive: true,
      onConfirm: () => {
        setBusyPasskeyId(passkey.id);
        setError(null);
        void deleteCmd({
          environmentId,
          input: { id: passkey.id },
        }).then((result) => {
          setBusyPasskeyId(null);
          if (result._tag === "Success") {
            setStatusMessage(gt`Passkey deleted.`);
          } else if (!isAtomCommandInterrupted(result)) {
            setError(errorDisplayMessage(squashAtomCommandFailure(result)));
          }
        });
      },
    });
  };

  const registrationInProgress =
    activeSession !== null &&
    (activeSession.status === "pending" || activeSession.status === "awaiting_ceremony");

  return (
    <View className="gap-3 rounded-2xl border border-border bg-card p-3.5">
      <View className="gap-0.5">
        <Text className="font-harpia-bold text-sm text-foreground">
          <T>Software Passkeys</T>
        </Text>
        <Text className="text-xs text-foreground-muted">
          <T>Enroll P-256 passkeys through the identity provider registration ceremony.</T>
        </Text>
      </View>

      {passkeys.length === 0 ? (
        <Text className="text-xs text-foreground-muted">
          <T>No passkeys registered for this profile.</T>
        </Text>
      ) : (
        <View className="gap-2">
          {passkeys.map((passkey) => {
            const revoked = passkey.revokedAt !== null;
            const busy = busyPasskeyId === passkey.id;
            return (
              <View
                key={passkey.id}
                className="gap-2 rounded-xl border border-border bg-card-alt p-3"
              >
                <View className="flex-row items-center justify-between gap-2">
                  <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                    <SymbolView
                      name={KEY_SYMBOL}
                      size={13}
                      tintColorClassName="accent-icon-muted"
                    />
                    <Text className="shrink font-mono text-xs font-semibold text-foreground">
                      {passkey.label ? `${passkey.label} (${passkey.rpId})` : passkey.rpId}
                    </Text>
                  </View>
                  <View
                    className={cn(
                      "rounded-full border px-2 py-0.5",
                      revoked
                        ? "border-border bg-subtle"
                        : "border-adaptive-emerald-600-400/30 bg-adaptive-emerald-600-400/15",
                    )}
                  >
                    <Text
                      className={cn(
                        "font-harpia-medium text-2xs",
                        revoked ? "text-foreground-muted" : "text-adaptive-emerald-600-400",
                      )}
                    >
                      {revoked ? gt`Revoked` : gt`Active`}
                    </Text>
                  </View>
                </View>
                <Text className="font-mono text-2xs text-foreground-muted">
                  {gt`ID: ${{ id: truncateCredentialId(passkey.credentialIdB64Url) }} · Counter: ${{ count: passkey.signCounter }}`}
                </Text>
                <View className="flex-row flex-wrap items-center gap-2">
                  {!revoked && canRevoke ? (
                    <Button
                      label={gt`Revoke`}
                      icon="slash.circle"
                      tone="secondary"
                      size="compact"
                      loading={busy}
                      disabled={busyPasskeyId !== null && !busy}
                      onPress={() => void handleRevoke(passkey)}
                    />
                  ) : null}
                  {canDelete ? (
                    <Button
                      label={gt`Delete`}
                      icon="trash"
                      tone="danger"
                      size="compact"
                      loading={busy}
                      disabled={busyPasskeyId !== null && !busy}
                      onPress={() => handleDelete(passkey)}
                    />
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      )}

      <View className="gap-2 border-t border-border pt-3">
        <Text className="font-harpia-medium text-xs text-foreground-muted">
          <T>IdP passkey registration URL</T>
        </Text>
        <TextInput
          value={registrationUrl}
          onChangeText={setRegistrationUrl}
          placeholder={gt`https://github.com/settings/security`}
          editable={canStart && !startingReg}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
        <Text className="font-harpia-medium text-xs text-foreground-muted">
          <T>Passkey label (optional)</T>
        </Text>
        <TextInput
          value={label}
          onChangeText={setLabel}
          placeholder={gt`Harpia Server Passkey`}
          editable={canStart && !startingReg}
        />
        {hasWebCredential ? (
          <View className="flex-row items-center justify-between gap-3 py-1">
            <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
              <T>Use sealed web credentials during registration</T>
            </Text>
            <ThemedSwitch
              value={useSealedCredentials}
              onValueChange={setUseSealedCredentials}
              disabled={!canStart || startingReg}
            />
          </View>
        ) : null}
      </View>

      {error ? <Notice tone="danger" icon="exclamationmark.circle" message={error} /> : null}
      {statusMessage ? <Notice icon="checkmark.circle" message={statusMessage} /> : null}

      <View className="flex-row flex-wrap items-center gap-2">
        <Button
          label={startingReg ? gt`Registering...` : gt`Register Passkey with IdP`}
          icon={KEY_SYMBOL}
          tone="primary"
          size="compact"
          loading={startingReg}
          disabled={!canStart || registrationInProgress}
          onPress={() => void handleStartRegistration()}
        />
        {registrationInProgress && canCancel ? (
          <Button
            label={gt`Cancel`}
            icon="xmark"
            tone="text"
            size="compact"
            loading={cancellingReg}
            onPress={() => void handleCancelRegistration()}
          />
        ) : null}
      </View>
    </View>
  );
}
