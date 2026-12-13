import {
  type EnvironmentId,
  type VaultApiKeyAuthType,
  type VaultApiKeyId,
  type VaultApiKeyMetadata,
  type VaultApprovalMode,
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
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";

interface VaultApiKeysSectionProps {
  readonly environmentId: EnvironmentId;
  readonly apiKeys: ReadonlyArray<VaultApiKeyMetadata>;
  readonly readOnly: boolean;
}

export function VaultApiKeysSection({
  environmentId,
  apiKeys,
  readOnly,
}: VaultApiKeysSectionProps) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const projects = useProjects().filter((p) => p.environmentId === environmentId);
  const deleteCmd = useAtomCommand(vaultAtoms.deleteApiKey);
  const [dialog, setDialog] = useState<
    | null
    | { readonly mode: "add" }
    | { readonly mode: "edit"; readonly apiKey: VaultApiKeyMetadata }
  >(null);
  const [deleteTarget, setDeleteTarget] = useState<VaultApiKeyMetadata | null>(null);

  const handleConfirmDelete = async () => {
    if (deleteTarget === null) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    await deleteCmd({ environmentId, input: { id: target.id } });
  };

  return (
    <>
      <SettingsSection
        {...setting("vault-api-keys")}
        headerAction={
          !readOnly ? (
            <Button size="xs" variant="outline" onClick={() => setDialog({ mode: "add" })}>
              <PlusIcon className="size-3" aria-hidden />
              <T>Add API key</T>
            </Button>
          ) : null
        }
      >
        {apiKeys.length === 0 ? (
          <SettingsRow
            title={gt`No API gateway keys configured.`}
            description={gt`Save API credentials with a host allowlist so agents call external APIs through the gateway without seeing the key.`}
          />
        ) : (
          apiKeys.map((apiKey) => (
            <SettingsRow
              key={apiKey.id}
              title={
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <code className="font-mono text-xs">{apiKey.name}</code>
                  <Badge size="sm" variant="secondary">
                    {apiKey.authType}
                  </Badge>
                  {apiKey.approvalMode === "ask" ? (
                    <Badge size="sm" variant="warning">
                      <T>Approval required</T>
                    </Badge>
                  ) : null}
                </span>
              }
              description={
                <span className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
                  <span className="font-mono break-all">
                    {apiKey.baseUrl} ({apiKey.maskedPreview})
                  </span>
                  {apiKey.allowedHosts.length > 0 ? (
                    <span>
                      <T>
                        Allowed hosts: <Var>{apiKey.allowedHosts.join(", ")}</Var>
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
                      onClick={() => setDialog({ mode: "edit", apiKey })}
                    >
                      <T>Edit</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => setDeleteTarget(apiKey)}
                      aria-label={gt`Delete ${{ name: apiKey.name }}`}
                    >
                      <Trash2Icon className="size-3.5" aria-hidden />
                    </Button>
                  </div>
                ) : null
              }
            />
          ))
        )}
      </SettingsSection>

      {dialog !== null ? (
        <VaultApiKeyDialog
          environmentId={environmentId}
          existing={dialog.mode === "edit" ? dialog.apiKey : undefined}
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
                Delete API key <Var>{deleteTarget?.name ?? ""}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>Gateway HTTP requests using this profile will fail immediately until recreated.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" onClick={handleConfirmDelete}>
              <T>Delete API key</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function VaultApiKeyDialog({
  environmentId,
  existing,
  projects,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly existing?: VaultApiKeyMetadata | undefined;
  readonly projects: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const upsertCmd = useAtomCommand(vaultAtoms.upsertApiKey);
  const [name, setName] = useState<string>(existing?.name ?? "");
  const [baseUrl, setBaseUrl] = useState<string>(existing?.baseUrl ?? "");
  const [secretValue, setSecretValue] = useState("");
  const [authType, setAuthType] = useState<VaultApiKeyAuthType>(existing?.authType ?? "bearer");
  const [headerName, setHeaderName] = useState<string>(existing?.headerName ?? "");
  const [headerPrefix, setHeaderPrefix] = useState<string>(existing?.headerPrefix ?? "");
  const [username, setUsername] = useState<string>(existing?.username ?? "");
  const [queryParam, setQueryParam] = useState<string>(existing?.queryParam ?? "");
  const [allowedHosts, setAllowedHosts] = useState<string>(existing?.allowedHosts.join(", ") ?? "");
  const [scope, setScope] = useState<VaultScope>(existing?.scope ?? "global");
  const [scopeKey, setScopeKey] = useState<string>(existing?.scopeKey ?? "");
  const [approvalMode, setApprovalMode] = useState<VaultApprovalMode>(
    existing?.approvalMode ?? "auto",
  );
  const [description, setDescription] = useState<string>(existing?.description ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    const slug = name.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(slug)) {
      setError(gt`Profile name must use lowercase letters, numbers, dots, dashes, or underscores.`);
      return;
    }
    if (!/^https?:\/\//i.test(baseUrl.trim())) {
      setError(gt`Base URL must start with http:// or https://.`);
      return;
    }
    if (existing === undefined && secretValue.length === 0) {
      setError(gt`Enter the API key secret value.`);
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
    const hosts = allowedHosts
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const res = await upsertCmd({
      environmentId,
      input: {
        ...(existing !== undefined ? { id: existing.id as VaultApiKeyId } : {}),
        name: VaultProfileSlug.make(slug),
        baseUrl: baseUrl.trim(),
        ...(hosts.length > 0 ? { allowedHosts: hosts } : {}),
        authType,
        ...(headerName.trim().length > 0 ? { headerName: headerName.trim() } : {}),
        ...(headerPrefix.length > 0 ? { headerPrefix } : {}),
        ...(username.trim().length > 0 ? { username: username.trim() } : {}),
        ...(queryParam.trim().length > 0 ? { queryParam: queryParam.trim() } : {}),
        ...(secretValue.length > 0 ? { secretValue } : {}),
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
            {existing ? gt`Edit ${{ name: existing.name }}` : gt`Add API gateway key`}
          </DialogTitle>
          <DialogDescription>
            <T>
              The gateway injects authentication headers on allowed hosts only and scrubs echoed
              tokens from responses.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="vault-api-key-form"
            className="grid gap-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="vault-apikey-name">
                <T>Profile slug</T>
              </Label>
              <Input
                id="vault-apikey-name"
                placeholder="stripe-prod"
                value={name}
                onChange={(event) => setName(event.target.value)}
                autoFocus
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="vault-apikey-url">
                <T>Base URL</T>
              </Label>
              <Input
                id="vault-apikey-url"
                placeholder="https://api.stripe.com"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="vault-apikey-secret">
                {existing ? <T>New API key (leave blank to keep current)</T> : <T>API key</T>}
              </Label>
              <Input
                id="vault-apikey-secret"
                type="password"
                placeholder={existing ? existing.maskedPreview : "sk_live_..."}
                value={secretValue}
                onChange={(event) => setSecretValue(event.target.value)}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>
                  <T>Auth method</T>
                </Label>
                <Select
                  value={authType}
                  onValueChange={(next) => {
                    if (
                      next === "bearer" ||
                      next === "header" ||
                      next === "basic" ||
                      next === "query"
                    ) {
                      setAuthType(next);
                    }
                  }}
                >
                  <SelectTrigger>
                    <SelectValue>
                      {authType === "bearer" ? (
                        <T>Bearer</T>
                      ) : authType === "header" ? (
                        <T>Custom header</T>
                      ) : authType === "basic" ? (
                        <T>Basic Auth</T>
                      ) : (
                        <T>Query param</T>
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="bearer">
                      <T>Bearer</T>
                    </SelectItem>
                    <SelectItem value="header">
                      <T>Custom header</T>
                    </SelectItem>
                    <SelectItem value="basic">
                      <T>Basic Auth</T>
                    </SelectItem>
                    <SelectItem value="query">
                      <T>Query param</T>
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

            {authType === "header" || authType === "bearer" ? (
              <div className="grid grid-cols-2 gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="vault-apikey-header">
                    <T>Header name</T>
                  </Label>
                  <Input
                    id="vault-apikey-header"
                    // oxlint-disable-next-line t3code/no-untranslated-copy -- HTTP header name example.
                    placeholder={authType === "bearer" ? "Authorization" : "X-API-Key"}
                    value={headerName}
                    onChange={(event) => setHeaderName(event.target.value)}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="vault-apikey-prefix">
                    <T>Header prefix</T>
                  </Label>
                  <Input
                    id="vault-apikey-prefix"
                    // oxlint-disable-next-line t3code/no-untranslated-copy -- HTTP auth scheme prefix example.
                    placeholder={authType === "bearer" ? "Bearer " : ""}
                    value={headerPrefix}
                    onChange={(event) => setHeaderPrefix(event.target.value)}
                  />
                </div>
              </div>
            ) : null}

            {authType === "basic" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="vault-apikey-user">
                  <T>Username</T>
                </Label>
                <Input
                  id="vault-apikey-user"
                  placeholder="api-user"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                />
              </div>
            ) : null}

            {authType === "query" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="vault-apikey-qparam">
                  <T>Query parameter name</T>
                </Label>
                <Input
                  id="vault-apikey-qparam"
                  placeholder="api_key"
                  value={queryParam}
                  onChange={(event) => setQueryParam(event.target.value)}
                />
              </div>
            ) : null}

            <div className="grid gap-1.5">
              <Label htmlFor="vault-apikey-hosts">
                <T>Allowed hosts (comma-separated, optional)</T>
              </Label>
              <Input
                id="vault-apikey-hosts"
                // oxlint-disable-next-line t3code/no-untranslated-copy -- Hostname allowlist syntax example.
                placeholder="api.stripe.com, *.stripe.com"
                value={allowedHosts}
                onChange={(event) => setAllowedHosts(event.target.value)}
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
                <Label htmlFor="vault-apikey-desc">
                  <T>Note (optional)</T>
                </Label>
                <Input
                  id="vault-apikey-desc"
                  placeholder={gt`Production billing`}
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                />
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
                <Label htmlFor="vault-apikey-folder">
                  <T>Folder path</T>
                </Label>
                <Input
                  id="vault-apikey-folder"
                  placeholder="/path/to/repository"
                  value={scopeKey}
                  onChange={(event) => setScopeKey(event.target.value)}
                />
              </div>
            ) : null}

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
          <Button type="submit" form="vault-api-key-form" disabled={saving}>
            {existing ? <T>Save changes</T> : <T>Save API key</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
