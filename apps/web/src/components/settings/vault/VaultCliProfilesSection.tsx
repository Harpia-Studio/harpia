import {
  type EnvironmentId,
  type VaultApprovalMode,
  type VaultCliProfileId,
  type VaultCliProfileMetadata,
  type VaultCliProvider,
  VaultProfileSlug,
  type VaultScope,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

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
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import {
  findCliPreset,
  formatKeyValueLines,
  parseKeyValueLines,
  VAULT_CLI_PRESETS,
} from "./vaultPresets";

interface VaultCliProfilesSectionProps {
  readonly environmentId: EnvironmentId;
  readonly cliProfiles: ReadonlyArray<VaultCliProfileMetadata>;
  readonly readOnly: boolean;
}

export function VaultCliProfilesSection({
  environmentId,
  cliProfiles,
  readOnly,
}: VaultCliProfilesSectionProps) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const projects = useProjects().filter((p) => p.environmentId === environmentId);
  const deleteCmd = useAtomCommand(vaultAtoms.deleteCliProfile);
  const [dialog, setDialog] = useState<
    | null
    | { readonly mode: "add" }
    | { readonly mode: "edit"; readonly profile: VaultCliProfileMetadata }
  >(null);
  const [deleteTarget, setDeleteTarget] = useState<VaultCliProfileMetadata | null>(null);

  const handleConfirmDelete = async () => {
    if (deleteTarget === null) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    await deleteCmd({ environmentId, input: { id: target.id } });
  };

  return (
    <>
      <SettingsSection
        {...setting("vault-cli-profiles")}
        headerAction={
          !readOnly ? (
            <Button size="xs" variant="outline" onClick={() => setDialog({ mode: "add" })}>
              <PlusIcon className="size-3" aria-hidden />
              <T>Add CLI profile</T>
            </Button>
          ) : null
        }
      >
        {cliProfiles.length === 0 ? (
          <SettingsRow
            title={gt`No CLI Vault profiles configured.`}
            description={gt`Connect AWS, GitHub, Google Cloud, Stripe, Sentry, Twilio, EAS, Vercel, Supabase, kubectl, Docker, or custom CLIs with sealed credentials.`}
          />
        ) : (
          cliProfiles.map((profile) => {
            const envCount =
              Object.keys(profile.envMapping).length + profile.inlineSecretKeys.length;
            return (
              <SettingsRow
                key={profile.id}
                title={
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <code className="font-mono text-xs">{profile.name}</code>
                    <Badge size="sm" variant="secondary">
                      {profile.provider}
                    </Badge>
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
                  </span>
                }
                control={
                  !readOnly ? (
                    <div className="flex items-center gap-1">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setDialog({ mode: "edit", profile })}
                      >
                        <T>Edit</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setDeleteTarget(profile)}
                        aria-label={gt`Delete ${{ name: profile.name }}`}
                      >
                        <Trash2Icon className="size-3.5" aria-hidden />
                      </Button>
                    </div>
                  ) : null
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
  const initialPreset = findCliPreset(existing?.provider ?? "gh");
  const [provider, setProvider] = useState<VaultCliProvider>(existing?.provider ?? "gh");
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
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleProviderChange = (next: VaultCliProvider) => {
    setProvider(next);
    if (existing === undefined) {
      const preset = findCliPreset(next);
      setName(preset.provider === "custom" ? "" : preset.provider);
      setBinary(preset.binary);
      setEnvMappingText(preset.suggestedEnvVars.map((v) => `${v}=${v}`).join("\n"));
    }
  };

  const handleSave = async () => {
    const slug = name.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(slug)) {
      setError(gt`Profile slug must use lowercase letters, numbers, dots, dashes, or underscores.`);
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

    setError(null);
    setSaving(true);
    const envMapping = parseKeyValueLines(envMappingText);
    const inlineSecrets = parseKeyValueLines(inlineSecretsText);
    const subcommands = allowedSubcommands
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);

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
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {existing ? gt`Edit ${{ name: existing.name }}` : gt`Add CLI Vault profile`}
          </DialogTitle>
          <DialogDescription>
            <T>
              Credentials are injected directly into the child process environment with shell
              expansion disabled and stdout/stderr scrubbed.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="vault-cli-profile-form"
            className="grid gap-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>
                  <T>Provider preset</T>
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
                <Label>
                  <T>Approval</T>
                </Label>
                <Select
                  value={approvalMode}
                  onValueChange={(next) => {
                    if (next === "auto" || next === "ask") setApprovalMode(next);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue>
                      {approvalMode === "auto" ? <T>Automatic</T> : <T>Require grant</T>}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="auto">
                      <T>Automatic</T>
                    </SelectItem>
                    <SelectItem value="ask">
                      <T>Require grant</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="vault-cli-name">
                  <T>Profile slug</T>
                </Label>
                <Input
                  id="vault-cli-name"
                  placeholder="aws-prod"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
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
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="vault-cli-mapping">
                <T>Vault secret mappings (ENV_VAR=SECRET_NAME, one per line)</T>
              </Label>
              <Textarea
                id="vault-cli-mapping"
                rows={3}
                // oxlint-disable-next-line t3code/no-untranslated-copy -- Env mapping syntax example.
                placeholder="GH_TOKEN=GH_TOKEN"
                value={envMappingText}
                onChange={(event) => setEnvMappingText(event.target.value)}
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="vault-cli-inline">
                <T>Inline sealed credentials (ENV_VAR=VALUE, optional)</T>
              </Label>
              <Textarea
                id="vault-cli-inline"
                rows={2}
                placeholder={
                  existing && existing.inlineSecretKeys.length > 0
                    ? gt`Existing keys: ${{ keys: existing.inlineSecretKeys.join(", ") }}`
                    : // oxlint-disable-next-line t3code/no-untranslated-copy -- Inline credential syntax example.
                      "API_TOKEN=secret_value"
                }
                value={inlineSecretsText}
                onChange={(event) => setInlineSecretsText(event.target.value)}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="vault-cli-subcmds">
                  <T>Allowed subcommands (optional)</T>
                </Label>
                <Input
                  id="vault-cli-subcmds"
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- CLI subcommand names example.
                  placeholder="s3, sts, ecs"
                  value={allowedSubcommands}
                  onChange={(event) => setAllowedSubcommands(event.target.value)}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="vault-cli-desc">
                  <T>Note (optional)</T>
                </Label>
                <Input
                  id="vault-cli-desc"
                  placeholder={gt`Read-only AWS account`}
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
          <Button type="submit" form="vault-cli-profile-form" disabled={saving}>
            {existing ? <T>Save changes</T> : <T>Save profile</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
