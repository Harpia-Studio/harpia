import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type VaultApprovalMode,
  type VaultCliProfileId,
  type VaultCliProfileMetadata,
  type VaultCliProvider,
  type VaultCliSsoAuthMode,
  type VaultCliSsoIdpAdapter,
  type VaultDiscoveredLocalCli,
  type VaultPasskeyId,
  type VaultPasskeyMetadata,
  type VaultPasskeyRegistrationSession,
  VaultProfileSlug,
  type VaultScope,
  type VaultWebCredentialMetadata,
} from "@harpia/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  HelpCircleIcon,
  KeyRoundIcon,
  Loader2Icon,
  LogInIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldOffIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useProjects } from "../../../state/entities";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vaultAtoms } from "../../../state/vault";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import {
  findCliPreset,
  findInvalidHttpsOrigin,
  formatKeyValueLines,
  parseArgTokens,
  parseKeyValueLines,
  parseOriginLines,
  truncateCredentialId,
  VAULT_CLI_PRESETS,
} from "./vaultPresets";

interface VaultCliProfilesSectionProps {
  readonly environmentId: EnvironmentId;
  readonly cliProfiles: ReadonlyArray<VaultCliProfileMetadata>;
  readonly webCredentials: ReadonlyArray<VaultWebCredentialMetadata>;
  readonly passkeys: ReadonlyArray<VaultPasskeyMetadata>;
  readonly readOnly: boolean;
}

export function VaultCliProfilesSection({
  environmentId,
  cliProfiles,
  webCredentials,
  passkeys,
  readOnly,
}: VaultCliProfilesSectionProps) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const projects = useProjects().filter((p) => p.environmentId === environmentId);
  const deleteCmd = useAtomCommand(vaultAtoms.deleteCliProfile);
  const startSsoCmd = useAtomCommand(vaultAtoms.startCliSsoLogin, { reportFailure: false });
  const discoverLocalClisCmd = useAtomCommand(vaultAtoms.discoverLocalClis, {
    reportFailure: false,
  });
  const canUpsertProfilePerm = useAtomValue(
    vaultAtoms.upsertCliProfile.permissionAtom(environmentId),
  );
  const canDeleteProfilePerm = useAtomValue(
    vaultAtoms.deleteCliProfile.permissionAtom(environmentId),
  );
  const canStartSsoPerm = useAtomValue(vaultAtoms.startCliSsoLogin.permissionAtom(environmentId));
  const canDiscoverLocalPerm = useAtomValue(
    vaultAtoms.discoverLocalClis.permissionAtom(environmentId),
  );

  const canUpsertProfile = !readOnly && canUpsertProfilePerm;
  const canDeleteProfile = !readOnly && canDeleteProfilePerm;
  const canStartSso = !readOnly && canStartSsoPerm;
  const canImportLocal = canUpsertProfile && canDiscoverLocalPerm;

  const [dialog, setDialog] = useState<
    | null
    | { readonly mode: "add" }
    | { readonly mode: "edit"; readonly profile: VaultCliProfileMetadata }
  >(null);
  const [importScan, setImportScan] = useState<
    | null
    | { readonly status: "loading" }
    | { readonly status: "error"; readonly message: string }
    | { readonly status: "ready"; readonly clis: ReadonlyArray<VaultDiscoveredLocalCli> }
  >(null);
  const [webAuthTarget, setWebAuthTarget] = useState<VaultCliProfileMetadata | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<VaultCliProfileMetadata | null>(null);
  const [startingSsoProfileId, setStartingSsoProfileId] = useState<VaultCliProfileId | null>(null);
  const importScanRequestRef = useRef(0);

  const runLocalCliScan = async () => {
    const requestId = ++importScanRequestRef.current;
    setImportScan({ status: "loading" });
    const result = await discoverLocalClisCmd({ environmentId, input: {} });
    if (importScanRequestRef.current !== requestId) return;
    if (AsyncResult.isSuccess(result)) {
      setImportScan({ status: "ready", clis: result.value.clis });
    } else {
      setImportScan({ status: "error", message: String(result.cause) });
    }
  };

  const closeImportDialog = () => {
    importScanRequestRef.current += 1;
    setImportScan(null);
  };

  const handleOpenImportDialog = () => {
    if (!canImportLocal) return;
    void runLocalCliScan();
  };

  const webAuthProfile =
    webAuthTarget !== null
      ? (cliProfiles.find((profile) => profile.id === webAuthTarget.id) ?? webAuthTarget)
      : null;

  const handleConfirmDelete = async () => {
    if (deleteTarget === null || !canDeleteProfile) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    await deleteCmd({ environmentId, input: { id: target.id } });
  };

  const handleStartSsoLogin = async (profile: VaultCliProfileMetadata) => {
    if (!canStartSso) return;
    setStartingSsoProfileId(profile.id);
    const result = await startSsoCmd({
      environmentId,
      input: { profileId: profile.id },
    });
    setStartingSsoProfileId(null);
    if (AsyncResult.isSuccess(result)) {
      toastManager.add({
        type: "success",
        title: gt`SSO login started for ${{ name: profile.name }}`,
        description: result.value.userCode
          ? gt`Device code: ${{ code: result.value.userCode }}`
          : gt`Follow the active SSO challenge banner to finish signing in.`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not start SSO login`,
        description: String(result.cause),
      });
    }
  };

  return (
    <>
      <SettingsSection
        {...setting("vault-cli-profiles")}
        headerAction={
          canUpsertProfile ? (
            <div className="flex items-center gap-1.5">
              {canImportLocal ? (
                <Button size="xs" variant="outline" onClick={handleOpenImportDialog}>
                  <DownloadIcon className="size-3" aria-hidden />
                  <T>Import local CLIs</T>
                </Button>
              ) : null}
              <Button size="xs" variant="outline" onClick={() => setDialog({ mode: "add" })}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add CLI profile</T>
              </Button>
            </div>
          ) : null
        }
      >
        {cliProfiles.length === 0 ? (
          <SettingsRow
            title={gt`No CLI Vault profiles configured.`}
            description={gt`Import CLIs already logged in on this host (AWS SSO, GitHub, Google Cloud, and more) or add one manually.`}
            control={
              canImportLocal ? (
                <Button size="xs" variant="default" onClick={handleOpenImportDialog}>
                  <DownloadIcon className="size-3" aria-hidden />
                  <T>Import local CLIs</T>
                </Button>
              ) : null
            }
          />
        ) : (
          cliProfiles.map((profile) => {
            const envCount =
              Object.keys(profile.envMapping).length + profile.inlineSecretKeys.length;
            const isSsoEnabled = profile.sso?.authMode === "sso_device_flow";
            const profileWebCredential = webCredentials.find(
              (credential) => credential.profileId === profile.id,
            );
            const profilePasskeys = passkeys.filter((passkey) => passkey.profileId === profile.id);
            const activePasskeyCount = profilePasskeys.filter(
              (passkey) => passkey.revokedAt === null,
            ).length;
            const showWebAuthButton =
              isSsoEnabled || profileWebCredential !== undefined || profilePasskeys.length > 0;

            return (
              <SettingsRow
                key={profile.id}
                title={
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <code className="font-mono text-xs">{profile.name}</code>
                    <Badge size="sm" variant="secondary">
                      {profile.provider}
                    </Badge>
                    {isSsoEnabled ? (
                      <Badge size="sm" variant="secondary">
                        <T>SSO Device Flow</T>
                      </Badge>
                    ) : null}
                    {profileWebCredential !== undefined || profile.hasWebCredential ? (
                      <Badge size="sm" variant="success">
                        <T>Web credentials</T>
                      </Badge>
                    ) : null}
                    {activePasskeyCount > 0 ? (
                      <Badge size="sm" variant="success">
                        <T>
                          <Var>{activePasskeyCount}</Var> passkeys
                        </T>
                      </Badge>
                    ) : null}
                    {profile.approvalMode === "ask" ? (
                      <Badge size="sm" variant="warning">
                        <T>Approval required</T>
                      </Badge>
                    ) : null}
                  </span>
                }
                description={
                  <span className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
                    <span className="font-mono">
                      {profile.binary} ({gt`${{ count: envCount }} env bindings`})
                    </span>
                    {profile.allowedSubcommands.length > 0 ? (
                      <span>
                        <T>
                          Allowed subcommands: <Var>{profile.allowedSubcommands.join(", ")}</Var>
                        </T>
                      </span>
                    ) : null}
                    {isSsoEnabled && (profile.sso?.allowedAuthOrigins.length ?? 0) > 0 ? (
                      <span>
                        <T>
                          Allowed origins:{" "}
                          <Var>{(profile.sso?.allowedAuthOrigins ?? []).join(", ")}</Var>
                        </T>
                      </span>
                    ) : null}
                  </span>
                }
                control={
                  <div className="flex flex-wrap items-center gap-1">
                    {isSsoEnabled && canStartSso ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={startingSsoProfileId === profile.id}
                        onClick={() => void handleStartSsoLogin(profile)}
                      >
                        <LogInIcon className="size-3" aria-hidden />
                        {startingSsoProfileId === profile.id ? (
                          <T>Starting...</T>
                        ) : (
                          <T>Start SSO Login</T>
                        )}
                      </Button>
                    ) : null}
                    {showWebAuthButton ? (
                      <Button
                        size="xs"
                        variant={
                          isSsoEnabled &&
                          profileWebCredential !== undefined &&
                          activePasskeyCount === 0
                            ? "default"
                            : "outline"
                        }
                        onClick={() => setWebAuthTarget(profile)}
                      >
                        <KeyRoundIcon className="size-3" aria-hidden />
                        {isSsoEnabled && activePasskeyCount === 0 ? (
                          profileWebCredential !== undefined ? (
                            <T>Continue setup</T>
                          ) : (
                            <T>Set up Auto-Login</T>
                          )
                        ) : (
                          <T>Auto-Login &amp; Passkey</T>
                        )}
                      </Button>
                    ) : null}
                    {canUpsertProfile ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setDialog({ mode: "edit", profile })}
                      >
                        <T>Edit</T>
                      </Button>
                    ) : null}
                    {canDeleteProfile ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setDeleteTarget(profile)}
                        aria-label={gt`Delete ${{ name: profile.name }}`}
                      >
                        <Trash2Icon className="size-3.5" aria-hidden />
                      </Button>
                    ) : null}
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>

      {dialog !== null ? (
        <VaultCliProfileDialog
          environmentId={environmentId}
          existing={dialog.mode === "edit" ? dialog.profile : undefined}
          projects={projects}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {importScan !== null ? (
        <VaultImportLocalClisDialog
          environmentId={environmentId}
          scanState={importScan}
          onRescan={() => void runLocalCliScan()}
          onOpenManualAdd={() => {
            closeImportDialog();
            setDialog({ mode: "add" });
          }}
          onConfigureAutoLogin={(profile) => {
            closeImportDialog();
            setWebAuthTarget(profile);
          }}
          onClose={closeImportDialog}
        />
      ) : null}

      {webAuthProfile !== null ? (
        <VaultWebAuthPasskeysDialog
          environmentId={environmentId}
          profile={webAuthProfile}
          webCredential={webCredentials.find(
            (credential) => credential.profileId === webAuthProfile.id,
          )}
          passkeys={passkeys.filter((passkey) => passkey.profileId === webAuthProfile.id)}
          canStartSso={canStartSso}
          startingSso={startingSsoProfileId === webAuthProfile.id}
          onStartSsoLogin={() => void handleStartSsoLogin(webAuthProfile)}
          readOnly={readOnly}
          onClose={() => setWebAuthTarget(null)}
        />
      ) : null}

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Delete CLI profile <Var>{deleteTarget?.name ?? ""}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Agents and CLI commands referencing this profile will no longer be able to run it.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" onClick={handleConfirmDelete}>
              <T>Delete profile</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function formatVaultErrorMessage(cause: unknown): string {
  const raw = String(cause);
  const match = /VaultOperationError:\s*([^\n]+?)\)\]\)\s*$/.exec(raw);
  if (match?.[1]) return match[1].trim();
  const inner = /Fail\((?:Error:\s*)?([^\n]+?)\)\]\)\s*$/.exec(raw);
  if (inner?.[1]) return inner[1].trim();
  return raw;
}

function formatElapsedSeconds(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function extractAwsProfileFromArgs(args: ReadonlyArray<string>): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--profile" && typeof args[i + 1] === "string") {
      return args[i + 1]!;
    }
    if (arg.startsWith("--profile=")) {
      return arg.slice("--profile=".length);
    }
  }
  return "";
}

function stripAwsProfileFromArgs(args: ReadonlyArray<string>): Array<string> {
  const out: Array<string> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--profile") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--profile=")) continue;
    out.push(arg);
  }
  return out;
}

function mergeOriginFromUrl(existingOrigins: ReadonlyArray<string>, rawUrl: string): Array<string> {
  const merged = new Set(existingOrigins);
  const trimmed = rawUrl.trim();
  if (trimmed.length > 0) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:") {
        merged.add(parsed.origin);
      }
    } catch {
      // Validated separately before save.
    }
  }
  return Array.from(merged);
}

function defaultSecurityPageUrl(
  adapter: VaultCliSsoIdpAdapter | undefined,
  portalUrl: string | undefined,
): string | null {
  if (portalUrl && portalUrl.trim().length > 0) return portalUrl.trim();
  if (adapter === "github") return "https://github.com/settings/security";
  if (adapter === "google") return "https://myaccount.google.com/security";
  return null;
}

function VaultCliProfileDialog({
  environmentId,
  existing,
  projects,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly existing?: VaultCliProfileMetadata | undefined;
  readonly projects: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const upsertCmd = useAtomCommand(vaultAtoms.upsertCliProfile);
  const canUpsert = useAtomValue(vaultAtoms.upsertCliProfile.permissionAtom(environmentId));
  const initialProvider: VaultCliProvider = existing?.provider ?? "aws";
  const initialPreset = findCliPreset(initialProvider);
  const initialAuthMode: VaultCliSsoAuthMode =
    existing?.sso?.authMode ??
    (initialPreset.defaultSso !== undefined ? "sso_device_flow" : "none");

  const [provider, setProvider] = useState<VaultCliProvider>(initialProvider);
  const [name, setName] = useState<string>(existing?.name ?? initialPreset.provider);
  const [binary, setBinary] = useState<string>(existing?.binary ?? initialPreset.binary);
  const [envMappingText, setEnvMappingText] = useState<string>(
    existing
      ? formatKeyValueLines(existing.envMapping)
      : initialPreset.suggestedEnvVars.map((v) => `${v}=${v}`).join("\n"),
  );
  const [inlineSecretsText, setInlineSecretsText] = useState("");
  const [allowedSubcommands, setAllowedSubcommands] = useState<string>(
    existing?.allowedSubcommands.join(", ") ?? "",
  );
  const [scope, setScope] = useState<VaultScope>(existing?.scope ?? "global");
  const [scopeKey, setScopeKey] = useState<string>(existing?.scopeKey ?? "");
  const [approvalMode, setApprovalMode] = useState<VaultApprovalMode>(
    existing?.approvalMode ?? "auto",
  );
  const [description, setDescription] = useState<string>(existing?.description ?? "");

  const [ssoAuthMode, setSsoAuthMode] = useState<VaultCliSsoAuthMode>(initialAuthMode);
  const [ssoIdpAdapter, setSsoIdpAdapter] = useState<VaultCliSsoIdpAdapter>(
    existing?.sso?.idpAdapter ?? initialPreset.defaultSso?.idpAdapter ?? "generic",
  );
  const [awsProfileName, setAwsProfileName] = useState<string>(
    extractAwsProfileFromArgs(existing?.extraArgs ?? []) ||
      extractAwsProfileFromArgs(existing?.sso?.loginArgs ?? []),
  );
  const [ssoLoginArgsText, setSsoLoginArgsText] = useState<string>(
    stripAwsProfileFromArgs(
      existing?.sso?.loginArgs ?? initialPreset.defaultSso?.loginArgs ?? [],
    ).join(" "),
  );
  const [ssoAllowedOriginsText, setSsoAllowedOriginsText] = useState<string>(
    (existing?.sso?.allowedAuthOrigins ?? initialPreset.defaultSso?.allowedAuthOrigins ?? []).join(
      "\n",
    ),
  );
  const [ssoPortalUrl, setSsoPortalUrl] = useState<string>(existing?.sso?.registrationUrl ?? "");
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleProviderChange = (next: VaultCliProvider) => {
    setProvider(next);
    if (existing === undefined) {
      const preset = findCliPreset(next);
      setName(preset.provider === "custom" ? "" : preset.provider);
      setBinary(preset.binary);
      setEnvMappingText(preset.suggestedEnvVars.map((v) => `${v}=${v}`).join("\n"));
      setAwsProfileName("");
      if (preset.defaultSso !== undefined) {
        setSsoAuthMode("sso_device_flow");
        setSsoIdpAdapter(preset.defaultSso.idpAdapter ?? "generic");
        setSsoLoginArgsText((preset.defaultSso.loginArgs ?? []).join(" "));
        setSsoAllowedOriginsText(preset.defaultSso.allowedAuthOrigins.join("\n"));
      } else {
        setSsoAuthMode("none");
        setSsoIdpAdapter("generic");
        setSsoLoginArgsText("");
        setSsoAllowedOriginsText("");
      }
    }
  };

  const handleSsoModeChange = (next: VaultCliSsoAuthMode) => {
    setSsoAuthMode(next);
    if (next === "sso_device_flow" && ssoAllowedOriginsText.trim().length === 0) {
      const preset = findCliPreset(provider);
      if (preset.defaultSso !== undefined) {
        setSsoIdpAdapter(preset.defaultSso.idpAdapter ?? "generic");
        if (ssoLoginArgsText.trim().length === 0) {
          setSsoLoginArgsText((preset.defaultSso.loginArgs ?? []).join(" "));
        }
        setSsoAllowedOriginsText(preset.defaultSso.allowedAuthOrigins.join("\n"));
      }
    }
  };

  const handleAwsProfileChange = (nextAwsProfile: string) => {
    setAwsProfileName(nextAwsProfile);
  };

  const handleSave = async () => {
    if (!canUpsert) return;
    const slug = name.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(slug)) {
      setError(gt`Profile name must use lowercase letters, numbers, dots, dashes, or underscores.`);
      return;
    }
    if (binary.trim().length === 0) {
      setError(gt`Enter the CLI binary name or path.`);
      return;
    }
    if (scope !== "global" && scopeKey.trim().length === 0) {
      setError(
        scope === "project" ? gt`Select a project for project scope.` : gt`Enter a folder path.`,
      );
      return;
    }

    const trimmedPortalUrl = ssoPortalUrl.trim();
    const baseOrigins = parseOriginLines(ssoAllowedOriginsText);
    const parsedOrigins =
      ssoAuthMode === "sso_device_flow"
        ? mergeOriginFromUrl(baseOrigins, trimmedPortalUrl)
        : baseOrigins;
    const parsedLoginArgs = parseArgTokens(ssoLoginArgsText);

    if (ssoAuthMode === "sso_device_flow") {
      const invalidOrigin = findInvalidHttpsOrigin(parsedOrigins);
      if (invalidOrigin !== null) {
        setError(
          gt`Allowed auth domains must use https:// URLs (invalid: ${{ origin: invalidOrigin }}).`,
        );
        return;
      }
      if (trimmedPortalUrl.length > 0 && findInvalidHttpsOrigin([trimmedPortalUrl]) !== null) {
        setError(gt`SSO Portal URL must be a valid https:// URL.`);
        return;
      }
    }

    setError(null);
    setSaving(true);
    const envMapping = ssoAuthMode === "none" ? parseKeyValueLines(envMappingText) : {};
    const inlineSecrets = ssoAuthMode === "none" ? parseKeyValueLines(inlineSecretsText) : {};
    const subcommands = allowedSubcommands
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);

    const awsExtraArgs =
      provider === "aws"
        ? awsProfileName.trim().length > 0
          ? ["--profile", awsProfileName.trim()]
          : []
        : existing?.extraArgs;
    const normalizedLoginArgs =
      provider === "aws" ? stripAwsProfileFromArgs(parsedLoginArgs) : parsedLoginArgs;

    const ssoConfig =
      ssoAuthMode === "sso_device_flow"
        ? {
            authMode: ssoAuthMode,
            allowedAuthOrigins: parsedOrigins,
            idpAdapter: ssoIdpAdapter,
            ...(normalizedLoginArgs.length > 0 ? { loginArgs: normalizedLoginArgs } : {}),
            ...(trimmedPortalUrl.length > 0 ? { registrationUrl: trimmedPortalUrl } : {}),
          }
        : {
            authMode: "none" as const,
            allowedAuthOrigins: [],
          };

    const res = await upsertCmd({
      environmentId,
      input: {
        ...(existing !== undefined ? { id: existing.id as VaultCliProfileId } : {}),
        name: VaultProfileSlug.make(slug),
        provider,
        binary: binary.trim(),
        envMapping,
        ...(Object.keys(inlineSecrets).length > 0 ? { inlineSecrets } : {}),
        allowedSubcommands: subcommands,
        ...(awsExtraArgs !== undefined ? { extraArgs: awsExtraArgs } : {}),
        sso: ssoConfig,
        scope,
        scopeKey: scope === "global" ? null : scopeKey.trim(),
        approvalMode,
        ...(description.trim().length > 0 ? { description: description.trim() } : {}),
      },
    });
    setSaving(false);
    if (AsyncResult.isSuccess(res)) {
      toastManager.add({
        type: "success",
        title: existing ? gt`Updated ${{ name: slug }}` : gt`Saved ${{ name: slug }}`,
      });
      onClose();
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {existing ? gt`Edit ${{ name: existing.name }}` : gt`Connect a CLI tool`}
          </DialogTitle>
          <DialogDescription>
            <T>Let agents run this CLI securely without exposing your credentials.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="vault-cli-profile-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>
                  <T>CLI tool</T>
                </Label>
                <Select
                  value={provider}
                  onValueChange={(next) => {
                    if (typeof next === "string") {
                      handleProviderChange(next as VaultCliProvider);
                    }
                  }}
                >
                  <SelectTrigger>
                    <SelectValue>{findCliPreset(provider).label}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {VAULT_CLI_PRESETS.map((preset) => (
                      <SelectItem key={preset.provider} value={preset.provider}>
                        {preset.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="grid gap-1.5">
                <Label htmlFor="vault-cli-name">
                  <T>Profile name</T>
                </Label>
                <Input
                  id="vault-cli-name"
                  placeholder="aws"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            </div>

            <div className="grid gap-1.5">
              <Label>
                <T>Sign-in method</T>
              </Label>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={ssoAuthMode === "sso_device_flow" ? "default" : "outline"}
                  onClick={() => handleSsoModeChange("sso_device_flow")}
                >
                  <T>Browser SSO</T>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={ssoAuthMode === "none" ? "default" : "outline"}
                  onClick={() => handleSsoModeChange("none")}
                >
                  <T>API Keys / Env vars</T>
                </Button>
              </div>
            </div>

            {ssoAuthMode === "sso_device_flow" ? (
              <div className="grid gap-3 rounded-md border border-border/70 p-3">
                {provider === "aws" ? (
                  <>
                    <div className="grid gap-1.5">
                      <Label htmlFor="vault-cli-aws-profile">
                        <T>AWS profile name (from ~/.aws/config)</T>
                      </Label>
                      <Input
                        id="vault-cli-aws-profile"
                        placeholder="BidChexProduction"
                        value={awsProfileName}
                        onChange={(event) => handleAwsProfileChange(event.target.value)}
                      />
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor="vault-cli-sso-portal">
                        <T>AWS Access Portal URL (optional)</T>
                      </Label>
                      <Input
                        id="vault-cli-sso-portal"
                        placeholder="https://your-company.awsapps.com/start"
                        value={ssoPortalUrl}
                        onChange={(event) => setSsoPortalUrl(event.target.value)}
                      />
                      <p className="text-xs text-muted-foreground">
                        <T>
                          Needed only if you want 1-click Auto-Login or a Harpia Passkey. Allowed
                          domains are configured automatically from this URL.
                        </T>
                      </p>
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      When your session expires, Harpia will show an approval card with a sign-in
                      link and one-time code. After saving, click Auto-Login &amp; Passkey to set up
                      1-click sign-in.
                    </T>
                  </p>
                )}
              </div>
            ) : (
              <div className="grid gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="vault-cli-mapping">
                    <T>Environment variable mappings</T>
                  </Label>
                  <Textarea
                    id="vault-cli-mapping"
                    rows={3}
                    // oxlint-disable-next-line harpia/no-untranslated-copy -- Env mapping syntax example.
                    placeholder="GH_TOKEN=GH_TOKEN"
                    value={envMappingText}
                    onChange={(event) => setEnvMappingText(event.target.value)}
                  />
                </div>

                <div className="grid gap-1.5">
                  <Label htmlFor="vault-cli-inline">
                    <T>Inline secrets (optional, KEY=VALUE)</T>
                  </Label>
                  <Textarea
                    id="vault-cli-inline"
                    rows={2}
                    placeholder={
                      existing && existing.inlineSecretKeys.length > 0
                        ? gt`Saved keys: ${{ keys: existing.inlineSecretKeys.join(", ") }}`
                        : // oxlint-disable-next-line harpia/no-untranslated-copy -- Inline credential syntax example.
                          "API_TOKEN=secret_value"
                    }
                    value={inlineSecretsText}
                    onChange={(event) => setInlineSecretsText(event.target.value)}
                  />
                </div>
              </div>
            )}

            <div className="border-t border-border/60 pt-2">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setShowAdvanced((prev) => !prev)}
              >
                {showAdvanced ? (
                  <ChevronDownIcon className="size-3.5" aria-hidden />
                ) : (
                  <ChevronRightIcon className="size-3.5" aria-hidden />
                )}
                <T>Advanced options</T>
              </Button>

              {showAdvanced ? (
                <div className="mt-3 grid gap-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div className="grid gap-1.5">
                      <Label htmlFor="vault-cli-binary">
                        <T>Binary</T>
                      </Label>
                      <Input
                        id="vault-cli-binary"
                        placeholder="aws"
                        value={binary}
                        onChange={(event) => setBinary(event.target.value)}
                      />
                    </div>
                    <div className="grid gap-1.5">
                      <Label>
                        <T>Agent approval</T>
                      </Label>
                      <Select
                        value={approvalMode}
                        onValueChange={(next) => {
                          if (next === "auto" || next === "ask") setApprovalMode(next);
                        }}
                      >
                        <SelectTrigger>
                          <SelectValue>
                            {approvalMode === "auto" ? <T>Automatic</T> : <T>Ask before running</T>}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="auto">
                            <T>Automatic</T>
                          </SelectItem>
                          <SelectItem value="ask">
                            <T>Ask before running</T>
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>

                  {ssoAuthMode === "sso_device_flow" ? (
                    <>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="grid gap-1.5">
                          <Label>
                            <T>Identity provider</T>
                          </Label>
                          <Select
                            value={ssoIdpAdapter}
                            onValueChange={(next) => {
                              if (
                                next === "aws_sso" ||
                                next === "github" ||
                                next === "google" ||
                                next === "generic"
                              ) {
                                setSsoIdpAdapter(next);
                              }
                            }}
                          >
                            <SelectTrigger>
                              <SelectValue>
                                {ssoIdpAdapter === "aws_sso" ? (
                                  <T>AWS IAM Identity Center</T>
                                ) : ssoIdpAdapter === "github" ? (
                                  <T>GitHub</T>
                                ) : ssoIdpAdapter === "google" ? (
                                  <T>Google</T>
                                ) : (
                                  <T>Generic</T>
                                )}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectPopup>
                              <SelectItem value="aws_sso">
                                <T>AWS IAM Identity Center</T>
                              </SelectItem>
                              <SelectItem value="github">
                                <T>GitHub</T>
                              </SelectItem>
                              <SelectItem value="google">
                                <T>Google</T>
                              </SelectItem>
                              <SelectItem value="generic">
                                <T>Generic</T>
                              </SelectItem>
                            </SelectPopup>
                          </Select>
                        </div>
                        <div className="grid gap-1.5">
                          <Label htmlFor="vault-cli-sso-args">
                            <T>Login command args</T>
                          </Label>
                          <Input
                            id="vault-cli-sso-args"
                            // oxlint-disable-next-line harpia/no-untranslated-copy -- CLI login args syntax example.
                            placeholder="sso login --no-browser"
                            value={ssoLoginArgsText}
                            onChange={(event) => setSsoLoginArgsText(event.target.value)}
                          />
                        </div>
                      </div>

                      <div className="grid gap-1.5">
                        <Label htmlFor="vault-cli-sso-origins">
                          <T>Allowed HTTPS domains (one per line)</T>
                        </Label>
                        <Textarea
                          id="vault-cli-sso-origins"
                          rows={2}
                          placeholder="https://device.sso.us-east-1.amazonaws.com"
                          value={ssoAllowedOriginsText}
                          onChange={(event) => setSsoAllowedOriginsText(event.target.value)}
                        />
                      </div>
                    </>
                  ) : null}

                  <div className="grid grid-cols-2 gap-3">
                    <div className="grid gap-1.5">
                      <Label htmlFor="vault-cli-subcmds">
                        <T>Allowed subcommands</T>
                      </Label>
                      <Input
                        id="vault-cli-subcmds"
                        // oxlint-disable-next-line harpia/no-untranslated-copy -- CLI subcommand names example.
                        placeholder="s3, sts, ecs"
                        value={allowedSubcommands}
                        onChange={(event) => setAllowedSubcommands(event.target.value)}
                      />
                    </div>
                    <div className="grid gap-1.5">
                      <Label htmlFor="vault-cli-desc">
                        <T>Note</T>
                      </Label>
                      <Input
                        id="vault-cli-desc"
                        placeholder={gt`Production AWS`}
                        value={description}
                        onChange={(event) => setDescription(event.target.value)}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="grid gap-1.5">
                      <Label>
                        <T>Scope</T>
                      </Label>
                      <Select
                        value={scope}
                        onValueChange={(next) => {
                          if (next === "global" || next === "project" || next === "folder") {
                            setScope(next);
                            if (next === "global") setScopeKey("");
                          }
                        }}
                      >
                        <SelectTrigger>
                          <SelectValue>
                            {scope === "global" ? (
                              <T>Global</T>
                            ) : scope === "project" ? (
                              <T>Project</T>
                            ) : (
                              <T>Folder</T>
                            )}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="global">
                            <T>Global</T>
                          </SelectItem>
                          <SelectItem value="project">
                            <T>Project</T>
                          </SelectItem>
                          <SelectItem value="folder">
                            <T>Folder</T>
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    </div>
                    {scope === "project" ? (
                      <div className="grid gap-1.5">
                        <Label>
                          <T>Project</T>
                        </Label>
                        <Select
                          value={scopeKey}
                          onValueChange={(next) => {
                            if (typeof next === "string") setScopeKey(next);
                          }}
                        >
                          <SelectTrigger>
                            <SelectValue placeholder={gt`Choose a project`} />
                          </SelectTrigger>
                          <SelectPopup>
                            {projects.map((project) => (
                              <SelectItem key={project.id} value={project.id}>
                                {project.title}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>
                    ) : scope === "folder" ? (
                      <div className="grid gap-1.5">
                        <Label htmlFor="vault-cli-folder">
                          <T>Folder path</T>
                        </Label>
                        <Input
                          id="vault-cli-folder"
                          placeholder="/path/to/repository"
                          value={scopeKey}
                          onChange={(event) => setScopeKey(event.target.value)}
                        />
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>

            {error !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="vault-cli-profile-form" disabled={saving || !canUpsert}>
            {existing ? <T>Save changes</T> : <T>Save profile</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

type LocalCliScanState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly clis: ReadonlyArray<VaultDiscoveredLocalCli> };

function VaultImportLocalClisDialog({
  environmentId,
  scanState,
  onRescan,
  onOpenManualAdd,
  onConfigureAutoLogin,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly scanState: LocalCliScanState;
  readonly onRescan: () => void;
  readonly onOpenManualAdd: () => void;
  readonly onConfigureAutoLogin: (profile: VaultCliProfileMetadata) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const upsertCmd = useAtomCommand(vaultAtoms.upsertCliProfile, { reportFailure: false });
  const canUpsert = useAtomValue(vaultAtoms.upsertCliProfile.permissionAtom(environmentId));

  const [selectionOverrides, setSelectionOverrides] = useState<Readonly<Record<string, boolean>>>(
    {},
  );
  const [slugOverrides, setSlugOverrides] = useState<Readonly<Record<string, string>>>({});
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importedProfiles, setImportedProfiles] =
    useState<ReadonlyArray<VaultCliProfileMetadata> | null>(null);

  const discovered = scanState.status === "ready" ? scanState.clis : [];
  const isSelected = (cli: VaultDiscoveredLocalCli): boolean =>
    selectionOverrides[cli.id] ?? !cli.alreadyImported;
  const slugFor = (cli: VaultDiscoveredLocalCli): string =>
    slugOverrides[cli.id] ?? cli.suggestedName;

  const selectedClis = discovered.filter((cli) => isSelected(cli));
  const firstSsoImported =
    importedProfiles?.find((profile) => profile.sso?.authMode === "sso_device_flow") ?? null;

  const handleToggle = (id: string, checked: boolean) => {
    setError(null);
    setSelectionOverrides((prev) => ({ ...prev, [id]: checked }));
  };

  const handleImport = async () => {
    if (!canUpsert || importing) return;
    if (selectedClis.length === 0) {
      setError(gt`Select at least one local CLI to import.`);
      return;
    }

    const prepared: Array<{ cli: VaultDiscoveredLocalCli; slug: string }> = [];
    const seenSlugs = new Set<string>();
    for (const cli of selectedClis) {
      const slug = slugFor(cli).trim().toLowerCase();
      if (slug.length > 64 || !/^[a-z0-9][a-z0-9._-]*$/.test(slug)) {
        setError(
          gt`Invalid profile name for ${{ label: cli.displayLabel }}. Use up to 64 lowercase letters, numbers, dots, dashes, or underscores.`,
        );
        return;
      }
      if (seenSlugs.has(slug)) {
        setError(gt`Duplicate profile name "${{ slug }}". Give each selected CLI a unique name.`);
        return;
      }
      seenSlugs.add(slug);
      prepared.push({ cli, slug });
    }

    setError(null);
    setImporting(true);
    const saved: Array<VaultCliProfileMetadata> = [];
    const savedCliIds = new Set<string>();
    const failed: Array<string> = [];

    try {
      for (const { cli, slug } of prepared) {
        const res = await upsertCmd({
          environmentId,
          input: {
            name: VaultProfileSlug.make(slug),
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
        if (AsyncResult.isSuccess(res)) {
          saved.push(res.value);
          savedCliIds.add(cli.id);
        } else {
          failed.push(`${slug}: ${String(res.cause)}`);
        }
      }
    } finally {
      setImporting(false);
    }

    if (savedCliIds.size > 0) {
      setSelectionOverrides((prev) => {
        const next = { ...prev };
        for (const id of savedCliIds) {
          next[id] = false;
        }
        return next;
      });
    }

    if (failed.length > 0 && saved.length === 0) {
      setError(failed[0] ?? gt`Could not import selected CLIs.`);
      return;
    }

    toastManager.add({
      type: "success",
      title:
        saved.length === 1
          ? gt`Imported ${{ name: saved[0]!.name }}`
          : gt`Imported ${{ count: saved.length }} CLI profiles`,
    });

    if (failed.length > 0) {
      setError(gt`Some profiles failed to import: ${{ detail: failed.join("; ") }}`);
    }

    const hasSsoImported = saved.some((profile) => profile.sso?.authMode === "sso_device_flow");
    if (hasSsoImported) {
      setImportedProfiles(saved);
    } else if (failed.length === 0) {
      onClose();
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !importing) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <div className="flex items-start justify-between gap-2 pr-6">
            <div className="grid gap-1">
              <DialogTitle>
                {importedProfiles !== null ? (
                  <T>Ready for 1-click Auto-Login</T>
                ) : (
                  <T>Import local CLIs</T>
                )}
              </DialogTitle>
              <DialogDescription>
                {importedProfiles !== null ? (
                  <T>
                    Your CLI profiles are saved with portal URLs and domains pre-filled. Set up
                    Auto-Login &amp; Passkey next so expired sessions renew in 1 click.
                  </T>
                ) : (
                  <T>
                    Import CLIs already configured on this host. AWS SSO profiles auto-fill their
                    profile flag, Access Portal URL, and allowed domains.
                  </T>
                )}
              </DialogDescription>
            </div>
            {importedProfiles === null ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={scanState.status === "loading" || importing}
                onClick={() => {
                  setSelectionOverrides({});
                  setSlugOverrides({});
                  setError(null);
                  onRescan();
                }}
                aria-label={gt`Rescan local CLIs`}
              >
                <RefreshCwIcon
                  className={`size-3.5 ${scanState.status === "loading" ? "animate-spin motion-reduce:animate-none" : ""}`}
                  aria-hidden
                />
              </Button>
            ) : null}
          </div>
        </DialogHeader>

        <DialogPanel>
          {importedProfiles !== null ? (
            <div className="grid gap-4">
              <div className="grid gap-2 rounded-md border border-border/70 p-3">
                {importedProfiles.map((profile) => (
                  <div
                    key={profile.id}
                    className="flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <span className="flex items-center gap-2 font-medium">
                      <CheckCircle2Icon className="size-4 text-success-foreground" aria-hidden />
                      <code className="font-mono">{profile.name}</code>
                      <Badge size="sm" variant="secondary">
                        {profile.provider}
                      </Badge>
                    </span>
                    {profile.sso?.authMode === "sso_device_flow" ? (
                      <Badge size="sm" variant="success">
                        <T>SSO ready</T>
                      </Badge>
                    ) : null}
                  </div>
                ))}
              </div>

              <div className="grid gap-2 rounded-md bg-muted/40 p-3 text-xs">
                <p className="font-medium text-foreground">
                  <T>Next steps for 1-click sign-in</T>
                </p>
                <ol className="grid gap-1.5 text-muted-foreground">
                  <li className="flex items-center gap-2 text-foreground">
                    <CheckCircle2Icon
                      className="size-3.5 shrink-0 text-success-foreground"
                      aria-hidden
                    />
                    <span>
                      <T>1. Local CLI imported with SSO portal and profile settings</T>
                    </span>
                  </li>
                  <li className="flex items-center gap-2">
                    <KeyRoundIcon className="size-3.5 shrink-0 text-primary" aria-hidden />
                    <span>
                      <T>2. Save sign-in credentials and enroll a Harpia Passkey</T>
                    </span>
                  </li>
                  <li className="flex items-center gap-2">
                    <LogInIcon className="size-3.5 shrink-0" aria-hidden />
                    <span>
                      <T>3. Run a live SSO test login to verify 1-click renewal</T>
                    </span>
                  </li>
                </ol>
              </div>
              {error !== null ? (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          ) : scanState.status === "loading" ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Loader2Icon className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />
              <T>Scanning local CLI configurations...</T>
            </div>
          ) : scanState.status === "error" ? (
            <div className="grid gap-3 py-4 text-xs">
              <p role="alert" className="text-destructive">
                {scanState.message}
              </p>
              <div className="flex items-center gap-2">
                <Button size="xs" variant="outline" onClick={onRescan}>
                  <T>Retry scan</T>
                </Button>
                <Button size="xs" variant="ghost" onClick={onOpenManualAdd}>
                  <T>Add manually</T>
                </Button>
              </div>
            </div>
          ) : discovered.length === 0 ? (
            <div className="grid gap-3 py-4 text-xs text-muted-foreground">
              <p>
                <T>
                  No local CLI configurations were found in this host&apos;s home directory (checked
                  AWS, GitHub, Google Cloud, kubectl, Docker, Stripe, Vercel, EAS, Sentry, Twilio,
                  and Supabase).
                </T>
              </p>
              <div>
                <Button size="xs" variant="outline" onClick={onOpenManualAdd}>
                  <PlusIcon className="size-3" aria-hidden />
                  <T>Add CLI profile manually</T>
                </Button>
              </div>
            </div>
          ) : (
            <div className="grid gap-2.5">
              {discovered.map((cli) => {
                const checked = isSelected(cli);
                const slugValue = slugFor(cli);
                const isSso = cli.sso?.authMode === "sso_device_flow";
                return (
                  <div key={cli.id} className="grid gap-2 rounded-md border border-border/70 p-3">
                    <div className="flex items-start gap-2.5">
                      <Checkbox
                        id={`import-cli-${cli.id}`}
                        checked={checked}
                        disabled={importing}
                        onCheckedChange={(next) => handleToggle(cli.id, next === true)}
                        className="mt-0.5"
                      />
                      <div className="grid min-w-0 flex-1 gap-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Label htmlFor={`import-cli-${cli.id}`} className="cursor-pointer">
                            {cli.displayLabel}
                          </Label>
                          <Badge size="sm" variant="secondary">
                            {cli.provider}
                          </Badge>
                          {cli.authStatus === "logged_in" ? (
                            <Badge size="sm" variant="success">
                              <T>Logged in</T>
                            </Badge>
                          ) : cli.authStatus === "expired" ? (
                            <Badge size="sm" variant="warning">
                              <T>Session expired</T>
                            </Badge>
                          ) : (
                            <Badge size="sm" variant="secondary">
                              <T>Configured</T>
                            </Badge>
                          )}
                          {isSso ? (
                            <Badge size="sm" variant="secondary">
                              <T>SSO ready</T>
                            </Badge>
                          ) : null}
                          {cli.alreadyImported ? (
                            <Badge size="sm" variant="outline">
                              <T>Already imported</T>
                            </Badge>
                          ) : null}
                        </div>

                        {cli.accountLabel ? (
                          <p className="truncate font-mono text-xs text-muted-foreground">
                            {cli.accountLabel}
                          </p>
                        ) : null}
                        {cli.sso?.registrationUrl ? (
                          <p className="truncate font-mono text-xs text-muted-foreground">
                            {cli.sso.registrationUrl}
                          </p>
                        ) : null}

                        {checked ? (
                          <div className="mt-1 flex items-center gap-2">
                            <Label htmlFor={`import-cli-slug-${cli.id}`} className="shrink-0">
                              <T>Profile name</T>
                            </Label>
                            <Input
                              id={`import-cli-slug-${cli.id}`}
                              maxLength={64}
                              value={slugValue}
                              disabled={importing}
                              onChange={(event) => {
                                setError(null);
                                setSlugOverrides((prev) => ({
                                  ...prev,
                                  [cli.id]: event.target.value,
                                }));
                              }}
                            />
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}

              {error !== null ? (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          )}
        </DialogPanel>

        <DialogFooter>
          {importedProfiles !== null ? (
            <>
              <Button variant="outline" onClick={onClose}>
                <T>Done</T>
              </Button>
              {firstSsoImported !== null ? (
                <Button onClick={() => onConfigureAutoLogin(firstSsoImported)}>
                  <KeyRoundIcon className="size-3.5" aria-hidden />
                  <T>Set up Auto-Login &amp; Passkey</T>
                </Button>
              ) : null}
            </>
          ) : (
            <>
              <Button variant="outline" disabled={importing} onClick={onClose}>
                <T>Cancel</T>
              </Button>
              {scanState.status === "ready" && discovered.length > 0 ? (
                <Button disabled={importing || !canUpsert} onClick={() => void handleImport()}>
                  <DownloadIcon className="size-3.5" aria-hidden />
                  {importing ? (
                    <T>Importing...</T>
                  ) : (
                    <T>
                      Import selected (<Var>{selectedClis.length}</Var>)
                    </T>
                  )}
                </Button>
              ) : null}
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function VaultWebAuthPasskeysDialog({
  environmentId,
  profile,
  webCredential,
  passkeys,
  canStartSso,
  startingSso,
  onStartSsoLogin,
  readOnly,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly profile: VaultCliProfileMetadata;
  readonly webCredential?: VaultWebCredentialMetadata | undefined;
  readonly passkeys: ReadonlyArray<VaultPasskeyMetadata>;
  readonly canStartSso: boolean;
  readonly startingSso: boolean;
  readonly onStartSsoLogin: () => void;
  readonly readOnly: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const upsertWebCredCmd = useAtomCommand(vaultAtoms.upsertWebCredential, { reportFailure: false });
  const deleteWebCredCmd = useAtomCommand(vaultAtoms.deleteWebCredential, { reportFailure: false });
  const previewTotpCmd = useAtomCommand(vaultAtoms.previewTotpCode, { reportFailure: false });
  const startPasskeyRegCmd = useAtomCommand(vaultAtoms.startPasskeyRegistration, {
    reportFailure: false,
  });
  const cancelPasskeyRegCmd = useAtomCommand(vaultAtoms.cancelPasskeyRegistration, {
    reportFailure: false,
  });
  const revokePasskeyCmd = useAtomCommand(vaultAtoms.revokePasskey, { reportFailure: false });
  const deletePasskeyCmd = useAtomCommand(vaultAtoms.deletePasskey, { reportFailure: false });

  const canUpsertWebCredPerm = useAtomValue(
    vaultAtoms.upsertWebCredential.permissionAtom(environmentId),
  );
  const canPreviewTotpPerm = useAtomValue(vaultAtoms.previewTotpCode.permissionAtom(environmentId));
  const canDeleteWebCredPerm = useAtomValue(
    vaultAtoms.deleteWebCredential.permissionAtom(environmentId),
  );
  const canStartPasskeyRegPerm = useAtomValue(
    vaultAtoms.startPasskeyRegistration.permissionAtom(environmentId),
  );
  const canCancelPasskeyRegPerm = useAtomValue(
    vaultAtoms.cancelPasskeyRegistration.permissionAtom(environmentId),
  );
  const canRevokePasskeyPerm = useAtomValue(vaultAtoms.revokePasskey.permissionAtom(environmentId));
  const canDeletePasskeyPerm = useAtomValue(vaultAtoms.deletePasskey.permissionAtom(environmentId));

  const canUpsertWebCred = !readOnly && canUpsertWebCredPerm;
  const canDeleteWebCred = !readOnly && canDeleteWebCredPerm;
  const canStartPasskeyReg = !readOnly && canStartPasskeyRegPerm;
  const canCancelPasskeyReg = !readOnly && canCancelPasskeyRegPerm;
  const canRevokePasskey = !readOnly && canRevokePasskeyPerm;
  const canDeletePasskey = !readOnly && canDeletePasskeyPerm;

  const adapter = profile.sso?.idpAdapter;
  const isSsoEnabled = profile.sso?.authMode === "sso_device_flow";
  const activePasskeyCount = passkeys.filter((passkey) => passkey.revokedAt === null).length;
  const securityPageUrl = defaultSecurityPageUrl(adapter, profile.sso?.registrationUrl);

  const [username, setUsername] = useState(webCredential?.username ?? "");
  const [password, setPassword] = useState("");
  const [totpSecret, setTotpSecret] = useState("");
  const [clearTotp, setClearTotp] = useState(false);
  const [showTotpHelp, setShowTotpHelp] = useState(false);
  const [showPasskeyHelp, setShowPasskeyHelp] = useState(activePasskeyCount === 0);
  const [credError, setCredError] = useState<string | null>(null);
  const [savingCred, setSavingCred] = useState(false);
  const [deletingCred, setDeletingCred] = useState(false);
  const [totpPreview, setTotpPreview] = useState<{
    readonly code: string;
    readonly expiresInSeconds: number;
  } | null>(null);
  const [loadingTotpPreview, setLoadingTotpPreview] = useState(false);

  const handleFetchTotpPreview = async () => {
    if (!canPreviewTotpPerm || loadingTotpPreview) return;
    setLoadingTotpPreview(true);
    setCredError(null);
    const res = await previewTotpCmd({
      environmentId,
      input: { profileId: profile.id },
    });
    setLoadingTotpPreview(false);
    if (AsyncResult.isSuccess(res)) {
      setTotpPreview({
        code: res.value.code,
        expiresInSeconds: res.value.expiresInSeconds,
      });
    } else {
      setCredError(String(res.cause));
    }
  };

  const handleCopyTotpCode = async () => {
    if (totpPreview === null) return;
    try {
      await navigator.clipboard.writeText(totpPreview.code);
      toastManager.add({
        type: "success",
        title: gt`Copied 6-digit code`,
      });
    } catch {
      toastManager.add({
        type: "error",
        title: gt`Could not copy code to clipboard`,
      });
    }
  };

  const [registrationUrl, setRegistrationUrl] = useState(securityPageUrl ?? "");
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [registeringPasskey, setRegisteringPasskey] = useState(false);
  const [enrollElapsedSec, setEnrollElapsedSec] = useState(0);
  const [activeRegistration, setActiveRegistration] =
    useState<VaultPasskeyRegistrationSession | null>(null);
  const [cancellingRegistration, setCancellingRegistration] = useState(false);
  const [busyPasskeyId, setBusyPasskeyId] = useState<VaultPasskeyId | null>(null);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- 1s elapsed timer while passkey enrollment runs in background
  useEffect(() => {
    if (!registeringPasskey) return;
    const timer = window.setInterval(() => {
      setEnrollElapsedSec((prev) => prev + 1);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [registeringPasskey]);

  const handleSaveWebCredential = async () => {
    if (!canUpsertWebCred) return;
    const trimmedUsername = username.trim();
    if (trimmedUsername.length === 0) {
      setCredError(gt`Enter your email or username.`);
      return;
    }
    const inheritedOrigins = mergeOriginFromUrl(
      webCredential?.allowedAuthOrigins ?? profile.sso?.allowedAuthOrigins ?? [],
      registrationUrl,
    );
    const invalidOrigin = findInvalidHttpsOrigin(inheritedOrigins);
    if (invalidOrigin !== null) {
      setCredError(
        gt`Allowed auth domains must use https:// URLs (invalid: ${{ origin: invalidOrigin }}).`,
      );
      return;
    }

    setCredError(null);
    setSavingCred(true);
    const trimmedPassword = password.trim();
    const trimmedTotp = totpSecret.trim();
    const res = await upsertWebCredCmd({
      environmentId,
      input: {
        profileId: profile.id,
        username: trimmedUsername,
        ...(trimmedPassword.length > 0 ? { password: trimmedPassword } : {}),
        ...(clearTotp
          ? { totpSecret: null }
          : trimmedTotp.length > 0
            ? { totpSecret: trimmedTotp }
            : {}),
        allowedAuthOrigins: inheritedOrigins,
      },
    });
    setSavingCred(false);
    if (AsyncResult.isSuccess(res)) {
      const savedHasTotp = res.value.hasTotp;
      setPassword("");
      setTotpSecret("");
      setClearTotp(false);
      if (!savedHasTotp) {
        setTotpPreview(null);
      }
      toastManager.add({
        type: "success",
        title: gt`Sign-in credentials saved for ${{ name: profile.name }}`,
      });
      if (savedHasTotp && canPreviewTotpPerm) {
        void handleFetchTotpPreview();
      }
    } else {
      setCredError(String(res.cause));
    }
  };

  const handleDeleteWebCredential = async () => {
    if (!canDeleteWebCred) return;
    setDeletingCred(true);
    const res = await deleteWebCredCmd({
      environmentId,
      input: { profileId: profile.id },
    });
    setDeletingCred(false);
    if (AsyncResult.isSuccess(res)) {
      setUsername("");
      setPassword("");
      setTotpSecret("");
      setClearTotp(false);
      toastManager.add({
        type: "success",
        title: gt`Sign-in credentials removed for ${{ name: profile.name }}`,
      });
    } else {
      setCredError(String(res.cause));
    }
  };

  const handleStartPasskeyRegistration = async () => {
    if (!canStartPasskeyReg) return;
    const trimmedUrl = registrationUrl.trim();
    if (trimmedUrl.length === 0 || findInvalidHttpsOrigin([trimmedUrl]) !== null) {
      setPasskeyError(
        gt`Enter your portal or security page https:// URL first (for example https://your-company.awsapps.com/start).`,
      );
      return;
    }

    setPasskeyError(null);
    setEnrollElapsedSec(0);
    setRegisteringPasskey(true);
    const res = await startPasskeyRegCmd({
      environmentId,
      input: {
        profileId: profile.id,
        registrationUrl: trimmedUrl,
        label: gt`Harpia ${{ name: profile.name }} Passkey`,
        useSealedCredentials: webCredential !== undefined,
      },
    });
    setRegisteringPasskey(false);
    if (AsyncResult.isSuccess(res)) {
      const session = res.value;
      setActiveRegistration(
        session.status === "pending" || session.status === "awaiting_ceremony" ? session : null,
      );
      if (session.status === "completed") {
        toastManager.add({
          type: "success",
          title: gt`Harpia Passkey enrolled for ${{ name: profile.name }}`,
        });
      } else if (session.status === "failed") {
        setPasskeyError(session.errorMessage ?? gt`Passkey enrollment failed.`);
      } else if (session.status === "cancelled") {
        toastManager.add({
          type: "info",
          title: gt`Passkey enrollment cancelled`,
        });
      }
    } else {
      setPasskeyError(formatVaultErrorMessage(res.cause));
    }
  };

  const handleCancelPasskeyRegistration = async () => {
    if (!canCancelPasskeyReg || activeRegistration === null) return;
    setCancellingRegistration(true);
    const res = await cancelPasskeyRegCmd({
      environmentId,
      input: { id: activeRegistration.id },
    });
    setCancellingRegistration(false);
    if (AsyncResult.isSuccess(res)) {
      setActiveRegistration(null);
      toastManager.add({
        type: "info",
        title: gt`Passkey enrollment cancelled`,
      });
    } else {
      setPasskeyError(String(res.cause));
    }
  };

  const handleRevokePasskey = async (passkey: VaultPasskeyMetadata) => {
    if (!canRevokePasskey) return;
    setBusyPasskeyId(passkey.id);
    const res = await revokePasskeyCmd({
      environmentId,
      input: { id: passkey.id },
    });
    setBusyPasskeyId(null);
    if (AsyncResult.isSuccess(res)) {
      toastManager.add({
        type: "success",
        title: gt`Revoked passkey for ${{ rpId: passkey.rpId }}`,
      });
    } else {
      setPasskeyError(String(res.cause));
    }
  };

  const handleDeletePasskey = async (passkey: VaultPasskeyMetadata) => {
    if (!canDeletePasskey) return;
    setBusyPasskeyId(passkey.id);
    const res = await deletePasskeyCmd({
      environmentId,
      input: { id: passkey.id },
    });
    setBusyPasskeyId(null);
    if (AsyncResult.isSuccess(res)) {
      toastManager.add({
        type: "success",
        title: gt`Deleted passkey for ${{ rpId: passkey.rpId }}`,
      });
    } else {
      setPasskeyError(String(res.cause));
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>
              Auto-Login &amp; Passkey for <Var>{profile.name}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Encrypted on this host and never visible to AI agents. Used only when you click
              Approve on an SSO prompt.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="grid gap-4">
            <div className="grid grid-cols-3 gap-2 rounded-md bg-muted/40 p-2.5 text-xs">
              <div className="flex items-center gap-1.5">
                <CheckCircle2Icon
                  className={`size-3.5 shrink-0 ${webCredential?.hasPassword ? "text-success-foreground" : "text-muted-foreground"}`}
                  aria-hidden
                />
                <span
                  className={webCredential?.hasPassword ? "font-medium" : "text-muted-foreground"}
                >
                  <T>1. Sign-in</T>
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <CheckCircle2Icon
                  className={`size-3.5 shrink-0 ${activePasskeyCount > 0 ? "text-success-foreground" : "text-muted-foreground"}`}
                  aria-hidden
                />
                <span className={activePasskeyCount > 0 ? "font-medium" : "text-muted-foreground"}>
                  <T>2. Passkey</T>
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <LogInIcon
                  className={`size-3.5 shrink-0 ${isSsoEnabled ? "text-foreground" : "text-muted-foreground"}`}
                  aria-hidden
                />
                <span className={isSsoEnabled ? "font-medium" : "text-muted-foreground"}>
                  <T>3. Test login</T>
                </span>
              </div>
            </div>

            <section className="grid gap-3 rounded-md border border-border/70 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <h3 className="text-sm font-medium">
                    <T>1. Account sign-in</T>
                  </h3>
                  {webCredential?.hasPassword ? (
                    <Badge size="sm" variant="success">
                      <T>Saved</T>
                    </Badge>
                  ) : null}
                  {webCredential?.hasTotp ? (
                    <Badge size="sm" variant="success">
                      <T>2FA key saved</T>
                    </Badge>
                  ) : null}
                </div>
                {webCredential !== undefined && canDeleteWebCred ? (
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={deletingCred}
                    onClick={() => void handleDeleteWebCredential()}
                  >
                    <Trash2Icon className="size-3" aria-hidden />
                    {deletingCred ? <T>Removing...</T> : <T>Remove</T>}
                  </Button>
                ) : null}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="vault-web-cred-username">
                    <T>Email or username</T>
                  </Label>
                  <Input
                    id="vault-web-cred-username"
                    autoComplete="username"
                    disabled={!canUpsertWebCred}
                    placeholder={gt`you@company.com`}
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="vault-web-cred-password">
                    <T>Password</T>
                  </Label>
                  <Input
                    id="vault-web-cred-password"
                    type="password"
                    autoComplete="new-password"
                    disabled={!canUpsertWebCred}
                    placeholder={
                      webCredential?.hasPassword
                        ? gt`Leave blank to keep saved`
                        : gt`Enter password`
                    }
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </div>
              </div>

              <div className="grid gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="vault-web-cred-totp">
                    <T>Authenticator app key (optional, for 6-digit 2FA codes)</T>
                  </Label>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setShowTotpHelp((prev) => !prev)}
                  >
                    <HelpCircleIcon className="size-3" aria-hidden />
                    <T>Where do I get this?</T>
                  </Button>
                </div>

                {showTotpHelp ? (
                  <div className="grid gap-1.5 rounded-md bg-muted/50 p-2.5 text-xs text-muted-foreground">
                    {adapter === "aws_sso" ? (
                      <>
                        <p className="font-medium text-foreground">
                          <T>How to get your AWS Authenticator setup key:</T>
                        </p>
                        <ol className="list-decimal space-y-1 pl-4">
                          <li>
                            <T>
                              Open your AWS Access Portal and go to MFA devices -&gt; Register
                              device.
                            </T>
                          </li>
                          <li>
                            <T>
                              Choose Authenticator app (like Google Authenticator or 1Password).
                            </T>
                          </li>
                          <li>
                            <T>
                              Click &quot;Show secret key&quot; under the QR code and paste that key
                              below.
                            </T>
                          </li>
                        </ol>
                      </>
                    ) : adapter === "github" ? (
                      <>
                        <p className="font-medium text-foreground">
                          <T>How to get your GitHub Authenticator setup key:</T>
                        </p>
                        <ol className="list-decimal space-y-1 pl-4">
                          <li>
                            <T>
                              Open GitHub Security Settings -&gt; Two-factor authentication -&gt;
                              Authenticator app.
                            </T>
                          </li>
                          <li>
                            <T>Click &quot;setup key&quot; under the QR code and paste it below.</T>
                          </li>
                        </ol>
                      </>
                    ) : adapter === "google" ? (
                      <>
                        <p className="font-medium text-foreground">
                          <T>How to get your Google Authenticator setup key:</T>
                        </p>
                        <ol className="list-decimal space-y-1 pl-4">
                          <li>
                            <T>
                              Open Google Security Settings -&gt; 2-Step Verification -&gt;
                              Authenticator.
                            </T>
                          </li>
                          <li>
                            <T>
                              Click &quot;Can&apos;t scan it?&quot; and paste the setup key below.
                            </T>
                          </li>
                        </ol>
                      </>
                    ) : (
                      <p>
                        <T>
                          In your account&apos;s 2FA / Authenticator app setup, click &quot;Enter a
                          setup key&quot; or &quot;Can&apos;t scan QR code&quot; and paste the key
                          below.
                        </T>
                      </p>
                    )}
                    {securityPageUrl !== null ? (
                      <a
                        href={securityPageUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-primary underline underline-offset-2"
                      >
                        <ExternalLinkIcon className="size-3" aria-hidden />
                        <span>{securityPageUrl}</span>
                      </a>
                    ) : null}
                  </div>
                ) : null}

                <Input
                  id="vault-web-cred-totp"
                  type="password"
                  autoComplete="off"
                  disabled={!canUpsertWebCred || clearTotp}
                  placeholder={
                    webCredential?.hasTotp
                      ? gt`Leave blank to keep saved key`
                      : gt`Paste the setup key from "Show secret key"`
                  }
                  value={totpSecret}
                  onChange={(event) => setTotpSecret(event.target.value)}
                />
                {webCredential?.hasTotp && canUpsertWebCred ? (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Switch
                      size="sm"
                      checked={clearTotp}
                      onCheckedChange={(checked) => {
                        setClearTotp(checked);
                        if (checked) setTotpSecret("");
                      }}
                    />
                    <T>Remove saved 2FA key on save</T>
                  </label>
                ) : null}

                {webCredential?.hasTotp && canPreviewTotpPerm ? (
                  <div className="mt-1 grid gap-2 rounded-md bg-muted/40 p-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-foreground">
                        <T>6-digit Authenticator code</T>
                      </span>
                      <div className="flex items-center gap-1.5">
                        {totpPreview !== null ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => void handleCopyTotpCode()}
                          >
                            <CopyIcon className="size-3" aria-hidden />
                            <T>Copy code</T>
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={loadingTotpPreview}
                          onClick={() => void handleFetchTotpPreview()}
                        >
                          <RefreshCwIcon
                            className={`size-3 ${loadingTotpPreview ? "animate-spin motion-reduce:animate-none" : ""}`}
                            aria-hidden
                          />
                          {totpPreview !== null ? <T>Refresh</T> : <T>Show 6-digit code</T>}
                        </Button>
                      </div>
                    </div>
                    {totpPreview !== null ? (
                      <div className="flex items-center justify-between gap-2">
                        <code className="font-mono text-base font-semibold tracking-widest text-foreground">
                          {totpPreview.code.length === 6
                            ? `${totpPreview.code.slice(0, 3)} ${totpPreview.code.slice(3)}`
                            : totpPreview.code}
                        </code>
                        <span className="text-muted-foreground">
                          <T>
                            Valid for ~<Var>{totpPreview.expiresInSeconds}</Var>s
                          </T>
                        </span>
                      </div>
                    ) : null}
                    <p className="text-muted-foreground">
                      <T>
                        Use this code to finish &quot;Assign MFA&quot; in your provider&apos;s
                        Authenticator setup.
                      </T>
                    </p>
                  </div>
                ) : null}
              </div>

              {credError !== null ? (
                <p role="alert" className="text-xs text-destructive">
                  {credError}
                </p>
              ) : null}

              {canUpsertWebCred ? (
                <div className="flex justify-end">
                  <Button
                    size="xs"
                    disabled={savingCred}
                    onClick={() => void handleSaveWebCredential()}
                  >
                    {savingCred ? <T>Saving...</T> : <T>Save credentials</T>}
                  </Button>
                </div>
              ) : null}
            </section>

            <section className="grid gap-3 rounded-md border border-border/70 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <h3 className="text-sm font-medium">
                    <T>2. Harpia Passkey (optional)</T>
                  </h3>
                  {passkeys.length > 0 ? (
                    <Badge size="sm" variant="secondary">
                      <T>
                        <Var>{passkeys.length}</Var> enrolled
                      </T>
                    </Badge>
                  ) : null}
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setShowPasskeyHelp((prev) => !prev)}
                >
                  <HelpCircleIcon className="size-3" aria-hidden />
                  <T>How it works</T>
                </Button>
              </div>

              <p className="text-xs text-muted-foreground">
                <T>
                  Harpia acts as a software security key so clicking Approve signs you in without
                  touching your phone or hardware key.
                </T>
              </p>

              {showPasskeyHelp ? (
                <div className="grid gap-1.5 rounded-md bg-muted/50 p-2.5 text-xs text-muted-foreground">
                  <p className="font-medium text-foreground">
                    {adapter === "aws_sso" ? (
                      <T>Step-by-step for AWS IAM Identity Center:</T>
                    ) : (
                      <T>Step-by-step Passkey setup:</T>
                    )}
                  </p>
                  <ol className="list-decimal space-y-1 pl-4">
                    <li>
                      <T>
                        Save your email and password in Step 1 above (or sign in manually when the
                        enrollment browser opens).
                      </T>
                    </li>
                    <li>
                      {adapter === "aws_sso" ? (
                        <T>
                          Confirm your AWS Access Portal URL below (auto-filled from ~/.aws/config)
                          and click Enroll Harpia Passkey.
                        </T>
                      ) : (
                        <T>
                          Enter your portal or MFA settings URL below and click Enroll Harpia
                          Passkey.
                        </T>
                      )}
                    </li>
                    <li>
                      <T>
                        Harpia registers its own encrypted FIDO2 passkey with your provider so
                        future SSO logins complete in 1 click.
                      </T>
                    </li>
                  </ol>
                </div>
              ) : null}

              {passkeys.length > 0 ? (
                <div className="grid gap-2">
                  {passkeys.map((passkey) => {
                    const isRevoked = passkey.revokedAt !== null;
                    const isBusy = busyPasskeyId === passkey.id;
                    return (
                      <div
                        key={passkey.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 p-2.5"
                      >
                        <div className="grid min-w-0 gap-0.5 text-xs">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-medium">{passkey.rpId}</span>
                            <Badge size="sm" variant={isRevoked ? "destructive" : "success"}>
                              {isRevoked ? <T>Revoked</T> : <T>Active</T>}
                            </Badge>
                          </div>
                          <span className="text-muted-foreground">
                            <T>
                              Key <Var>{truncateCredentialId(passkey.credentialIdB64Url)}</Var> ·
                              used <Var>{passkey.signCounter}</Var> times
                            </T>
                          </span>
                        </div>

                        <div className="flex items-center gap-1">
                          {!isRevoked && canRevokePasskey ? (
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={isBusy}
                              onClick={() => void handleRevokePasskey(passkey)}
                            >
                              <ShieldOffIcon className="size-3" aria-hidden />
                              <T>Revoke</T>
                            </Button>
                          ) : null}
                          {canDeletePasskey ? (
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={isBusy}
                              onClick={() => void handleDeletePasskey(passkey)}
                              aria-label={gt`Delete passkey ${{ rpId: passkey.rpId }}`}
                            >
                              <Trash2Icon className="size-3.5" aria-hidden />
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {canStartPasskeyReg ? (
                <div className="grid gap-2.5">
                  <div className="grid gap-1.5">
                    <Label htmlFor="vault-passkey-reg-url">
                      <T>Portal or MFA settings URL</T>
                    </Label>
                    <Input
                      id="vault-passkey-reg-url"
                      placeholder="https://your-company.awsapps.com/start"
                      value={registrationUrl}
                      onChange={(event) => setRegistrationUrl(event.target.value)}
                    />
                  </div>

                  {registeringPasskey ? (
                    <div
                      role="status"
                      aria-live="polite"
                      className="grid gap-1.5 rounded-md border border-border/70 bg-muted/40 p-2.5 text-xs transition-opacity duration-200 ease-out motion-reduce:transition-none"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-2 font-medium text-foreground">
                          <Loader2Icon
                            className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                            aria-hidden
                          />
                          <T>Enrolling Harpia Passkey in background...</T>
                        </span>
                        <span className="font-mono text-muted-foreground tabular-nums">
                          {formatElapsedSeconds(enrollElapsedSec)}
                        </span>
                      </div>
                      <p className="text-muted-foreground">
                        <T>
                          Signing into your portal in an isolated headless browser, opening MFA
                          devices, and registering a sealed FIDO2 passkey. Usually takes 10–35s.
                        </T>
                      </p>
                    </div>
                  ) : null}

                  {activeRegistration !== null ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 p-2 text-xs">
                      <span>
                        <T>
                          Enrolling passkey (<Var>{activeRegistration.status}</Var>)...
                        </T>
                      </span>
                      {canCancelPasskeyReg ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={cancellingRegistration}
                          onClick={() => void handleCancelPasskeyRegistration()}
                        >
                          {cancellingRegistration ? <T>Cancelling...</T> : <T>Cancel</T>}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}

                  {passkeyError !== null ? (
                    <div
                      role="alert"
                      className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive"
                    >
                      {passkeyError}
                    </div>
                  ) : null}

                  <div className="flex justify-end">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={registeringPasskey}
                      onClick={() => void handleStartPasskeyRegistration()}
                    >
                      <KeyRoundIcon className="size-3" aria-hidden />
                      {registeringPasskey ? (
                        <T>Enrolling passkey...</T>
                      ) : (
                        <T>Enroll Harpia Passkey</T>
                      )}
                    </Button>
                  </div>
                </div>
              ) : null}
            </section>

            {isSsoEnabled && canStartSso ? (
              <section className="grid gap-2.5 rounded-md border border-border/70 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-medium">
                    <T>3. Test 1-click SSO login</T>
                  </h3>
                  <Button
                    size="xs"
                    variant="default"
                    disabled={startingSso}
                    onClick={onStartSsoLogin}
                  >
                    <LogInIcon className="size-3" aria-hidden />
                    {startingSso ? <T>Starting...</T> : <T>Test SSO login</T>}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Runs a live SSO login for this profile and opens the Harpia approval banner so
                    you can test 1-click auto-login right now.
                  </T>
                </p>
              </section>
            ) : null}
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
