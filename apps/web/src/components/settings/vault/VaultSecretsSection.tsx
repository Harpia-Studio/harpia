import {
  type EnvironmentId,
  type VaultApprovalMode,
  type VaultScope,
  type VaultSecretId,
  type VaultSecretKind,
  type VaultSecretMetadata,
  VaultSecretName,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { CopyIcon, EyeIcon, EyeOffIcon, PlusIcon, Trash2Icon, UploadIcon } from "lucide-react";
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
import { Switch } from "../../ui/switch";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";

interface VaultSecretsSectionProps {
  readonly environmentId: EnvironmentId;
  readonly secrets: ReadonlyArray<VaultSecretMetadata>;
  readonly readOnly: boolean;
}

export function VaultSecretsSection({
  environmentId,
  secrets,
  readOnly,
}: VaultSecretsSectionProps) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const allProjects = useProjects();
  const projects = allProjects.filter((p) => p.environmentId === environmentId);
  const revealCmd = useAtomCommand(vaultAtoms.revealSecret);
  const deleteCmd = useAtomCommand(vaultAtoms.deleteSecret);

  const [scopeFilter, setScopeFilter] = useState<"all" | VaultScope>("all");
  const [revealed, setRevealed] = useState<Readonly<Record<string, string>>>({});
  const [editDialog, setEditDialog] = useState<
    | null
    | { readonly mode: "add" }
    | { readonly mode: "edit"; readonly secret: VaultSecretMetadata }
  >(null);
  const [importOpen, setImportOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<VaultSecretMetadata | null>(null);

  const filteredSecrets =
    scopeFilter === "all" ? secrets : secrets.filter((item) => item.scope === scopeFilter);

  const projectNameById = new Map<string, string>(projects.map((p) => [p.id, p.title] as const));

  const handleToggleReveal = async (secret: VaultSecretMetadata) => {
    if (revealed[secret.id] !== undefined) {
      const next = { ...revealed };
      delete next[secret.id];
      setRevealed(next);
      return;
    }
    const res = await revealCmd({ environmentId, input: { id: secret.id } });
    if (AsyncResult.isSuccess(res)) {
      setRevealed({ ...revealed, [secret.id]: res.value.value });
    }
  };

  const handleCopyRevealed = async (value: string, name: string) => {
    await navigator.clipboard.writeText(value);
    toastManager.add({
      type: "success",
      title: gt`Copied ${{ name }}`,
    });
  };

  const handleConfirmDelete = async () => {
    if (deleteTarget === null) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    const res = await deleteCmd({ environmentId, input: { id: target.id } });
    if (AsyncResult.isSuccess(res)) {
      const next = { ...revealed };
      delete next[target.id];
      setRevealed(next);
    }
  };

  const formatScopeBadge = (secret: VaultSecretMetadata) => {
    if (secret.scope === "global") return gt`Global`;
    if (secret.scope === "project") {
      const title =
        secret.scopeKey !== null ? (projectNameById.get(secret.scopeKey) ?? secret.scopeKey) : "";
      return gt`Project: ${{ title }}`;
    }
    return gt`Folder: ${{ path: secret.scopeKey ?? "" }}`;
  };

  return (
    <>
      <SettingsSection
        {...setting("vault-secrets")}
        headerAction={
          !readOnly ? (
            <div className="flex items-center gap-1.5">
              <Button size="xs" variant="outline" onClick={() => setImportOpen(true)}>
                <UploadIcon className="size-3" aria-hidden />
                <T>Import .env</T>
              </Button>
              <Button size="xs" variant="outline" onClick={() => setEditDialog({ mode: "add" })}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add secret</T>
              </Button>
            </div>
          ) : null
        }
      >
        <div className="flex flex-wrap items-center gap-1.5 px-4 py-2.5">
          {(["all", "global", "project", "folder"] as const).map((tab) => (
            <Button
              key={tab}
              size="xs"
              variant={scopeFilter === tab ? "secondary" : "ghost"}
              onClick={() => setScopeFilter(tab)}
            >
              {tab === "all" ? (
                <T>All</T>
              ) : tab === "global" ? (
                <T>Global</T>
              ) : tab === "project" ? (
                <T>Project</T>
              ) : (
                <T>Folder</T>
              )}
            </Button>
          ))}
        </div>

        {filteredSecrets.length === 0 ? (
          <SettingsRow
            title={gt`No environment secrets stored yet.`}
            description={gt`Save encrypted variables scoped globally, per project, or per folder, or import a .env file.`}
          />
        ) : (
          filteredSecrets.map((secret) => {
            const revealedValue = revealed[secret.id];
            return (
              <SettingsRow
                key={secret.id}
                title={
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <code className="font-mono text-xs">{secret.name}</code>
                    <Badge size="sm" variant="secondary">
                      {formatScopeBadge(secret)}
                    </Badge>
                    {secret.approvalMode === "ask" ? (
                      <Badge size="sm" variant="warning">
                        <T>Approval required</T>
                      </Badge>
                    ) : null}
                  </span>
                }
                description={
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="font-mono text-xs text-muted-foreground break-all">
                      {revealedValue ?? secret.maskedPreview}
                    </span>
                    {secret.description ? (
                      <span className="text-xs text-muted-foreground">{secret.description}</span>
                    ) : null}
                  </span>
                }
                control={
                  <div className="flex items-center gap-1">
                    {!readOnly ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => handleToggleReveal(secret)}
                        aria-label={
                          revealedValue !== undefined
                            ? gt`Hide ${{ name: secret.name }}`
                            : gt`Reveal ${{ name: secret.name }}`
                        }
                      >
                        {revealedValue !== undefined ? (
                          <EyeOffIcon className="size-3.5" aria-hidden />
                        ) : (
                          <EyeIcon className="size-3.5" aria-hidden />
                        )}
                      </Button>
                    ) : null}
                    {revealedValue !== undefined ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => handleCopyRevealed(revealedValue, secret.name)}
                        aria-label={gt`Copy ${{ name: secret.name }}`}
                      >
                        <CopyIcon className="size-3.5" aria-hidden />
                      </Button>
                    ) : null}
                    {!readOnly ? (
                      <>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => setEditDialog({ mode: "edit", secret })}
                        >
                          <T>Edit</T>
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => setDeleteTarget(secret)}
                          aria-label={gt`Delete ${{ name: secret.name }}`}
                        >
                          <Trash2Icon className="size-3.5" aria-hidden />
                        </Button>
                      </>
                    ) : null}
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>

      {editDialog !== null ? (
        <VaultSecretDialog
          environmentId={environmentId}
          existing={editDialog.mode === "edit" ? editDialog.secret : undefined}
          projects={projects}
          onClose={() => setEditDialog(null)}
        />
      ) : null}

      {importOpen ? (
        <VaultImportDotEnvDialog
          environmentId={environmentId}
          projects={projects}
          onClose={() => setImportOpen(false)}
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
                Delete secret <Var>{deleteTarget?.name ?? ""}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This permanently removes the encrypted value from the local vault. Commands and CLI
                profiles mapped to it will no longer receive it.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" onClick={handleConfirmDelete}>
              <T>Delete secret</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function VaultSecretDialog({
  environmentId,
  existing,
  projects,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly existing?: VaultSecretMetadata | undefined;
  readonly projects: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const upsertCmd = useAtomCommand(vaultAtoms.upsertSecret);
  const [name, setName] = useState<string>(existing?.name ?? "");
  const [value, setValue] = useState("");
  const [scope, setScope] = useState<VaultScope>(existing?.scope ?? "global");
  const [scopeKey, setScopeKey] = useState<string>(existing?.scopeKey ?? "");
  const [kind, setKind] = useState<VaultSecretKind>(existing?.kind ?? "env");
  const [approvalMode, setApprovalMode] = useState<VaultApprovalMode>(
    existing?.approvalMode ?? "auto",
  );
  const [description, setDescription] = useState<string>(existing?.description ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    const trimmedName = name.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedName)) {
      setError(gt`Secret name must look like an environment variable (for example API_KEY).`);
      return;
    }
    if (existing === undefined && value.length === 0) {
      setError(gt`Enter a secret value.`);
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
    const res = await upsertCmd({
      environmentId,
      input: {
        ...(existing !== undefined ? { id: existing.id as VaultSecretId } : {}),
        name: VaultSecretName.make(trimmedName),
        ...(value.length > 0 ? { value } : {}),
        scope,
        scopeKey: scope === "global" ? null : scopeKey.trim(),
        kind,
        approvalMode,
        ...(description.trim().length > 0 ? { description: description.trim() } : {}),
      },
    });
    setSaving(false);
    if (AsyncResult.isSuccess(res)) {
      toastManager.add({
        type: "success",
        title: existing ? gt`Updated ${{ name: trimmedName }}` : gt`Saved ${{ name: trimmedName }}`,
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
            {existing ? gt`Edit ${{ name: existing.name }}` : gt`Add encrypted secret`}
          </DialogTitle>
          <DialogDescription>
            <T>
              Stored with AES-256-GCM encryption. Agents can use it through vault commands without
              reading the raw value.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="vault-secret-form"
            className="grid gap-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="vault-secret-name">
                <T>Variable name</T>
              </Label>
              <Input
                id="vault-secret-name"
                // oxlint-disable-next-line t3code/no-untranslated-copy -- Env variable identifier example.
                placeholder="DATABASE_URL"
                value={name}
                onChange={(event) => setName(event.target.value)}
                autoFocus
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="vault-secret-value">
                {existing ? <T>New value (leave blank to keep current)</T> : <T>Secret value</T>}
              </Label>
              <Input
                id="vault-secret-value"
                type="password"
                placeholder={existing ? existing.maskedPreview : gt`Enter secret value`}
                value={value}
                onChange={(event) => setValue(event.target.value)}
              />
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
            ) : null}

            {scope === "folder" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="vault-secret-folder">
                  <T>Folder path</T>
                </Label>
                <Input
                  id="vault-secret-folder"
                  placeholder="/path/to/repository"
                  value={scopeKey}
                  onChange={(event) => setScopeKey(event.target.value)}
                />
              </div>
            ) : null}

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>
                  <T>Kind</T>
                </Label>
                <Select
                  value={kind}
                  onValueChange={(next) => {
                    if (
                      next === "env" ||
                      next === "api_key" ||
                      next === "cli_credential" ||
                      next === "sudo"
                    ) {
                      setKind(next);
                    }
                  }}
                >
                  <SelectTrigger>
                    <SelectValue>
                      {kind === "env" ? (
                        <T>Env variable</T>
                      ) : kind === "api_key" ? (
                        <T>API key</T>
                      ) : kind === "cli_credential" ? (
                        <T>CLI credential</T>
                      ) : (
                        <T>Sudo</T>
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="env">
                      <T>Env variable</T>
                    </SelectItem>
                    <SelectItem value="api_key">
                      <T>API key</T>
                    </SelectItem>
                    <SelectItem value="cli_credential">
                      <T>CLI credential</T>
                    </SelectItem>
                    <SelectItem value="sudo">
                      <T>Sudo</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>

              <div className="grid gap-1.5">
                <Label htmlFor="vault-secret-desc">
                  <T>Note (optional)</T>
                </Label>
                <Input
                  id="vault-secret-desc"
                  placeholder={gt`Staging credentials`}
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </div>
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
          <Button type="submit" form="vault-secret-form" disabled={saving}>
            {existing ? <T>Save changes</T> : <T>Save secret</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function VaultImportDotEnvDialog({
  environmentId,
  projects,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projects: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const importCmd = useAtomCommand(vaultAtoms.importDotEnv);
  const [scope, setScope] = useState<VaultScope>("global");
  const [scopeKey, setScopeKey] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [content, setContent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const handleImport = async () => {
    if (content.trim().length === 0) {
      setError(gt`Paste one or more KEY=VALUE lines to import.`);
      return;
    }
    if (scope !== "global" && scopeKey.trim().length === 0) {
      setError(
        scope === "project" ? gt`Select a project for project scope.` : gt`Enter a folder path.`,
      );
      return;
    }
    setError(null);
    setImporting(true);
    const res = await importCmd({
      environmentId,
      input: {
        scope,
        scopeKey: scope === "global" ? null : scopeKey.trim(),
        content,
        overwrite,
      },
    });
    setImporting(false);
    if (AsyncResult.isSuccess(res)) {
      const { imported, updated, skipped } = res.value;
      toastManager.add({
        type: "success",
        title: gt`Imported ${{ imported }}, updated ${{ updated }}, skipped ${{ skipped }}`,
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
            <T>Import .env variables</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Paste lines from a .env file. Values are encrypted immediately and never stored in
              plain text.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="vault-import-dotenv-form"
            className="grid gap-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              void handleImport();
            }}
          >
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>
                  <T>Target scope</T>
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
              <div className="flex items-end gap-2 pb-1.5">
                <Switch checked={overwrite} onCheckedChange={setOverwrite} id="vault-import-ow" />
                <Label htmlFor="vault-import-ow">
                  <T>Overwrite existing</T>
                </Label>
              </div>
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
            ) : null}

            {scope === "folder" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="vault-import-folder">
                  <T>Folder path</T>
                </Label>
                <Input
                  id="vault-import-folder"
                  placeholder="/path/to/repository"
                  value={scopeKey}
                  onChange={(event) => setScopeKey(event.target.value)}
                />
              </div>
            ) : null}

            <div className="grid gap-1.5">
              <Label htmlFor="vault-import-content">
                <T>.env content</T>
              </Label>
              <Textarea
                id="vault-import-content"
                rows={7}
                // oxlint-disable-next-line t3code/no-untranslated-copy -- Dotenv syntax example.
                placeholder={"DATABASE_URL=postgres://...\nSTRIPE_SECRET_KEY=sk_live_..."}
                value={content}
                onChange={(event) => setContent(event.target.value)}
              />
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
          <Button type="submit" form="vault-import-dotenv-form" disabled={importing}>
            <T>Import variables</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
