import type {
  EnvironmentId,
  VaultAuditEntry,
  VaultGrant,
  VaultGrantTargetType,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import {
  PlusIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { useAtomCommand } from "../../../state/use-atom-command";
import { vaultAtoms } from "../../../state/vault";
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
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";

interface VaultGrantsAuditSectionProps {
  readonly environmentId: EnvironmentId;
  readonly grants: ReadonlyArray<VaultGrant>;
  readonly audit: {
    readonly totalEntries: number;
    readonly chainValid: boolean;
    readonly latestEntries: ReadonlyArray<VaultAuditEntry>;
  };
  readonly readOnly: boolean;
  readonly onRefresh: () => void;
}

export function VaultGrantsAuditSection({
  environmentId,
  grants,
  audit,
  readOnly,
  onRefresh,
}: VaultGrantsAuditSectionProps) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const revokeCmd = useAtomCommand(vaultAtoms.revokeGrant);
  const [grantDialogOpen, setGrantDialogOpen] = useState(false);

  const handleRevoke = async (grant: VaultGrant) => {
    const res = await revokeCmd({ environmentId, input: { id: grant.id } });
    if (AsyncResult.isSuccess(res)) {
      toastManager.add({ type: "info", title: gt`Revoked temporary grant` });
    }
  };

  return (
    <>
      <SettingsSection
        {...setting("vault-grants")}
        headerAction={
          !readOnly ? (
            <Button size="xs" variant="outline" onClick={() => setGrantDialogOpen(true)}>
              <PlusIcon className="size-3" aria-hidden />
              <T>Create grant</T>
            </Button>
          ) : null
        }
      >
        {grants.length === 0 ? (
          <SettingsRow
            title={gt`No active temporary grants.`}
            description={gt`Create a short-lived grant when a profile, secret, shielded path, or high-risk sudo command requires approval.`}
          />
        ) : (
          grants.map((grant) => (
            <SettingsRow
              key={grant.id}
              title={
                <span className="flex flex-wrap items-center gap-1.5">
                  <Badge size="sm" variant="secondary">
                    {grant.targetType}
                  </Badge>
                  <code className="font-mono text-xs">{grant.targetKey}</code>
                  <Badge size="sm" variant="outline">
                    {grant.action}
                  </Badge>
                  {grant.singleUse ? (
                    <Badge size="sm" variant="info">
                      <T>Single-use</T>
                    </Badge>
                  ) : null}
                </span>
              }
              description={gt`Expires at ${{ time: new Date(grant.expiresAt).toLocaleTimeString() }}`}
              control={
                !readOnly ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => handleRevoke(grant)}
                    aria-label={gt`Revoke grant`}
                  >
                    <Trash2Icon className="size-3.5" aria-hidden />
                  </Button>
                ) : null
              }
            />
          ))
        )}
      </SettingsSection>

      <SettingsSection
        {...setting("vault-audit")}
        headerAction={
          <div className="flex items-center gap-2">
            <Badge size="sm" variant={audit.chainValid ? "success" : "destructive"}>
              {audit.chainValid ? (
                <>
                  <ShieldCheckIcon className="size-3" aria-hidden />
                  <T>Chain valid</T>
                </>
              ) : (
                <>
                  <ShieldAlertIcon className="size-3" aria-hidden />
                  <T>Chain tampered</T>
                </>
              )}
            </Badge>
            <Button
              size="xs"
              variant="ghost"
              onClick={onRefresh}
              aria-label={gt`Refresh audit log`}
            >
              <RefreshCwIcon className="size-3" aria-hidden />
            </Button>
          </div>
        }
      >
        {audit.latestEntries.length === 0 ? (
          <SettingsRow
            title={gt`No vault activity recorded yet.`}
            description={gt`Every secret write, reveal, gateway request, CLI execution, shield check, and sudo command is recorded in a SHA-256 hash chain.`}
          />
        ) : (
          <div className="max-h-72 divide-y divide-border overflow-y-auto">
            {audit.latestEntries.slice(0, 30).map((entry) => (
              <div
                key={entry.id}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Badge
                    size="sm"
                    variant={
                      entry.outcome === "allowed" || entry.outcome === "approved"
                        ? "success"
                        : entry.outcome === "denied"
                          ? "warning"
                          : "error"
                    }
                  >
                    {entry.outcome}
                  </Badge>
                  <Badge size="sm" variant="secondary">
                    {entry.actor}
                  </Badge>
                  <code className="font-mono text-foreground">{entry.action}</code>
                  <span className="font-mono text-muted-foreground">
                    {entry.targetType}:{entry.targetName}
                  </span>
                  {entry.detail ? (
                    <span className="text-muted-foreground break-all">({entry.detail})</span>
                  ) : null}
                </div>
                <span className="shrink-0 font-mono text-muted-foreground">
                  {new Date(entry.timestamp).toLocaleTimeString()}
                </span>
              </div>
            ))}
          </div>
        )}
      </SettingsSection>

      {grantDialogOpen ? (
        <VaultCreateGrantDialog
          environmentId={environmentId}
          onClose={() => setGrantDialogOpen(false)}
        />
      ) : null}
    </>
  );
}

function VaultCreateGrantDialog({
  environmentId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const createCmd = useAtomCommand(vaultAtoms.createGrant);
  const [targetType, setTargetType] = useState<VaultGrantTargetType>("cli_profile");
  const [targetKey, setTargetKey] = useState("");
  const [action, setAction] = useState("run");
  const [ttlSeconds, setTtlSeconds] = useState("300");
  const [singleUse, setSingleUse] = useState(true);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    if (targetKey.trim().length === 0 || action.trim().length === 0) return;
    setSaving(true);
    const res = await createCmd({
      environmentId,
      input: {
        targetType,
        targetKey: targetKey.trim(),
        action: action.trim(),
        ttlSeconds: Number(ttlSeconds) || 300,
        singleUse,
      },
    });
    setSaving(false);
    if (AsyncResult.isSuccess(res)) {
      toastManager.add({
        type: "success",
        title: gt`Created temporary grant for ${{ target: targetKey.trim() }}`,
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
            <T>Create temporary grant</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Temporarily authorizes an approval-gated secret, CLI profile, API key, shielded path,
              or high-risk sudo command.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="vault-grant-form"
            className="grid gap-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label>
                  <T>Target type</T>
                </Label>
                <Select
                  value={targetType}
                  onValueChange={(next) => {
                    if (
                      next === "secret" ||
                      next === "api_key" ||
                      next === "cli_profile" ||
                      next === "shield_path" ||
                      next === "sudo"
                    ) {
                      setTargetType(next);
                      setAction(
                        next === "api_key"
                          ? "http"
                          : next === "shield_path"
                            ? "read"
                            : next === "sudo"
                              ? "execute"
                              : "run",
                      );
                    }
                  }}
                >
                  <SelectTrigger>
                    <SelectValue>
                      {targetType === "cli_profile" ? (
                        <T>CLI profile</T>
                      ) : targetType === "api_key" ? (
                        <T>API key</T>
                      ) : targetType === "secret" ? (
                        <T>Env secret</T>
                      ) : targetType === "shield_path" ? (
                        <T>Shielded path</T>
                      ) : (
                        <T>Managed Sudo</T>
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="cli_profile">
                      <T>CLI profile</T>
                    </SelectItem>
                    <SelectItem value="api_key">
                      <T>API key</T>
                    </SelectItem>
                    <SelectItem value="secret">
                      <T>Env secret</T>
                    </SelectItem>
                    <SelectItem value="shield_path">
                      <T>Shielded path</T>
                    </SelectItem>
                    <SelectItem value="sudo">
                      <T>Managed Sudo</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>

              <div className="grid gap-1.5">
                <Label>
                  <T>Duration</T>
                </Label>
                <Select
                  value={ttlSeconds}
                  onValueChange={(next) => {
                    if (typeof next === "string") setTtlSeconds(next);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue>
                      {ttlSeconds === "60" ? (
                        <T>1 minute</T>
                      ) : ttlSeconds === "900" ? (
                        <T>15 minutes</T>
                      ) : ttlSeconds === "3600" ? (
                        <T>1 hour</T>
                      ) : (
                        <T>5 minutes</T>
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="60">
                      <T>1 minute</T>
                    </SelectItem>
                    <SelectItem value="300">
                      <T>5 minutes</T>
                    </SelectItem>
                    <SelectItem value="900">
                      <T>15 minutes</T>
                    </SelectItem>
                    <SelectItem value="3600">
                      <T>1 hour</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="vault-grant-key">
                  <T>Target name or path</T>
                </Label>
                <Input
                  id="vault-grant-key"
                  placeholder={targetType === "shield_path" ? "/path/to/.env" : "aws-prod"}
                  value={targetKey}
                  onChange={(event) => setTargetKey(event.target.value)}
                  autoFocus
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="vault-grant-action">
                  <T>Action</T>
                </Label>
                <Input
                  id="vault-grant-action"
                  value={action}
                  onChange={(event) => setAction(event.target.value)}
                />
              </div>
            </div>

            <div className="flex items-center gap-2">
              <Switch checked={singleUse} onCheckedChange={setSingleUse} id="vault-grant-once" />
              <Label htmlFor="vault-grant-once">
                <T>Single-use (revoke immediately after one matching operation)</T>
              </Label>
            </div>
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="vault-grant-form"
            disabled={saving || targetKey.trim().length === 0}
          >
            <T>
              Grant <Var>{targetKey.trim() || "access"}</Var>
            </T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
