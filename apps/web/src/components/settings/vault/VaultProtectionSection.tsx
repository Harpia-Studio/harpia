import type {
  EnvSanitizationTier,
  EnvironmentId,
  VaultShieldConfig,
  VaultShieldMode,
  VaultSudoConfig,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { LockIcon, UnlockIcon } from "lucide-react";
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

interface VaultProtectionSectionProps {
  readonly environmentId: EnvironmentId;
  readonly shield: VaultShieldConfig;
  readonly sudo: VaultSudoConfig;
  readonly readOnly: boolean;
}

export function VaultProtectionSection({
  environmentId,
  shield,
  sudo,
  readOnly,
}: VaultProtectionSectionProps) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const updateShieldCmd = useAtomCommand(vaultAtoms.updateShieldConfig);
  const updateSudoCmd = useAtomCommand(vaultAtoms.updateSudoConfig);
  const setSudoPasswordCmd = useAtomCommand(vaultAtoms.setSudoPassword);

  const serverPatterns = shield.protectedPatterns.join(", ");
  const serverAllowedCmds = sudo.allowedCommands.join(", ");
  const [patternsDraft, setPatternsDraft] = useState<string | null>(null);
  const [allowedCmdsDraft, setAllowedCmdsDraft] = useState<string | null>(null);
  const [unlockOpen, setUnlockOpen] = useState(false);

  const displayedPatterns = patternsDraft ?? serverPatterns;
  const displayedAllowedCmds = allowedCmdsDraft ?? serverAllowedCmds;

  const handleSavePatterns = async () => {
    const patterns = displayedPatterns
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const res = await updateShieldCmd({
      environmentId,
      input: { protectedPatterns: patterns },
    });
    if (AsyncResult.isSuccess(res)) {
      setPatternsDraft(null);
      toastManager.add({ type: "success", title: gt`Updated protected patterns` });
    }
  };

  const handleSaveAllowedCommands = async () => {
    const commands = displayedAllowedCmds
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const res = await updateSudoCmd({
      environmentId,
      input: { allowedCommands: commands },
    });
    if (AsyncResult.isSuccess(res)) {
      setAllowedCmdsDraft(null);
      toastManager.add({ type: "success", title: gt`Updated Managed Sudo allowlist` });
    }
  };

  const handleLockSudo = async () => {
    const res = await setSudoPasswordCmd({ environmentId, input: { password: null } });
    if (AsyncResult.isSuccess(res)) {
      toastManager.add({ type: "info", title: gt`Managed Sudo session locked` });
    }
  };

  return (
    <>
      <SettingsSection {...setting("vault-shield")}>
        <SettingsRow
          title={gt`Shield enforcement mode`}
          description={gt`Controls how T3 Code guards sensitive files and scrubs agent subprocess output.`}
          control={
            <div className="w-40">
              <Select
                disabled={readOnly}
                value={shield.mode}
                onValueChange={(next) => {
                  if (next === "off" || next === "soft_scrub" || next === "strict") {
                    void updateShieldCmd({
                      environmentId,
                      input: { mode: next as VaultShieldMode },
                    });
                  }
                }}
              >
                <SelectTrigger size="sm">
                  <SelectValue>
                    {shield.mode === "off" ? (
                      <T>Off</T>
                    ) : shield.mode === "strict" ? (
                      <T>Strict</T>
                    ) : (
                      <T>Soft scrub</T>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="off">
                    <T>Off</T>
                  </SelectItem>
                  <SelectItem value="soft_scrub">
                    <T>Soft scrub</T>
                  </SelectItem>
                  <SelectItem value="strict">
                    <T>Strict</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />

        <SettingsRow
          title={gt`Child environment sanitization`}
          description={gt`Strips ambient credentials before launching vault-managed subprocesses.`}
          control={
            <div className="w-40">
              <Select
                disabled={readOnly}
                value={shield.envSanitizationTier}
                onValueChange={(next) => {
                  if (next === "off" || next === "standard" || next === "strict") {
                    void updateShieldCmd({
                      environmentId,
                      input: { envSanitizationTier: next as EnvSanitizationTier },
                    });
                  }
                }}
              >
                <SelectTrigger size="sm">
                  <SelectValue>
                    {shield.envSanitizationTier === "off" ? (
                      <T>Off</T>
                    ) : shield.envSanitizationTier === "strict" ? (
                      <T>Strict</T>
                    ) : (
                      <T>Standard</T>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="off">
                    <T>Off</T>
                  </SelectItem>
                  <SelectItem value="standard">
                    <T>Standard</T>
                  </SelectItem>
                  <SelectItem value="strict">
                    <T>Strict</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />

        <SettingsRow
          title={gt`Protect .env files`}
          description={gt`Blocks direct agent reads of .env, .env.local, and symlinks pointing to them while allowing .env.example.`}
          control={
            <Switch
              disabled={readOnly}
              checked={shield.blockDotEnvReads}
              onCheckedChange={(checked) => {
                void updateShieldCmd({ environmentId, input: { blockDotEnvReads: checked } });
              }}
            />
          }
        />

        <SettingsRow
          title={gt`Protect SSH keys`}
          description={gt`Blocks direct agent reads of private keys inside ~/.ssh.`}
          control={
            <Switch
              disabled={readOnly}
              checked={shield.blockSshKeyReads}
              onCheckedChange={(checked) => {
                void updateShieldCmd({ environmentId, input: { blockSshKeyReads: checked } });
              }}
            />
          }
        />

        <SettingsRow
          title={gt`Custom protected path patterns`}
          description={gt`Comma-separated globs such as *.pem, *.key, or credentials.json.`}
          control={
            <div className="flex w-72 max-w-full items-center gap-1.5">
              <Input
                disabled={readOnly}
                // oxlint-disable-next-line t3code/no-untranslated-copy -- Glob pattern syntax example.
                placeholder="*.pem, *.key"
                value={displayedPatterns}
                onChange={(event) => setPatternsDraft(event.target.value)}
              />
              {!readOnly ? (
                <Button size="sm" variant="outline" onClick={handleSavePatterns}>
                  <T>Save</T>
                </Button>
              ) : null}
            </div>
          }
        />
      </SettingsSection>

      <SettingsSection
        {...setting("vault-sudo")}
        headerAction={
          sudo.enabled && !readOnly ? (
            sudo.hasActiveSession ? (
              <Button size="xs" variant="outline" onClick={handleLockSudo}>
                <LockIcon className="size-3" aria-hidden />
                <T>Lock session</T>
              </Button>
            ) : (
              <Button size="xs" variant="outline" onClick={() => setUnlockOpen(true)}>
                <UnlockIcon className="size-3" aria-hidden />
                <T>Unlock session</T>
              </Button>
            )
          ) : null
        }
      >
        <SettingsRow
          title={
            <span className="flex flex-wrap items-center gap-1.5">
              <span>
                <T>Enable Managed Sudo</T>
              </span>
              {sudo.enabled ? (
                <Badge size="sm" variant={sudo.hasActiveSession ? "success" : "secondary"}>
                  {sudo.hasActiveSession ? <T>Unlocked</T> : <T>Locked</T>}
                </Badge>
              ) : null}
            </span>
          }
          description={
            sudo.hasActiveSession && sudo.sessionExpiresAt !== null
              ? gt`In-memory session expires at ${{ time: new Date(sudo.sessionExpiresAt).toLocaleTimeString() }}. Destructive commands and shells stay blocked.`
              : gt`Holds your sudo password encrypted in memory for a short TTL and delivers it only over stdin without shell expansion.`
          }
          control={
            <Switch
              disabled={readOnly}
              checked={sudo.enabled}
              onCheckedChange={(checked) => {
                void updateSudoCmd({ environmentId, input: { enabled: checked } });
              }}
            />
          }
        />

        <SettingsRow
          title={gt`Session TTL`}
          description={gt`Automatically zeroes and clears the in-memory sudo password after this duration.`}
          control={
            <div className="w-36">
              <Select
                disabled={readOnly}
                value={String(sudo.sessionTtlSeconds)}
                onValueChange={(next) => {
                  const seconds = Number(next);
                  if (Number.isFinite(seconds) && seconds >= 60) {
                    void updateSudoCmd({
                      environmentId,
                      input: { sessionTtlSeconds: seconds },
                    });
                  }
                }}
              >
                <SelectTrigger size="sm">
                  <SelectValue>
                    {sudo.sessionTtlSeconds === 300 ? (
                      <T>5 minutes</T>
                    ) : sudo.sessionTtlSeconds === 1800 ? (
                      <T>30 minutes</T>
                    ) : sudo.sessionTtlSeconds === 3600 ? (
                      <T>60 minutes</T>
                    ) : (
                      <T>15 minutes</T>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="300">
                    <T>5 minutes</T>
                  </SelectItem>
                  <SelectItem value="900">
                    <T>15 minutes</T>
                  </SelectItem>
                  <SelectItem value="1800">
                    <T>30 minutes</T>
                  </SelectItem>
                  <SelectItem value="3600">
                    <T>60 minutes</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />

        <SettingsRow
          title={gt`Require grant for system-modifying commands`}
          description={gt`Requires an explicit temporary grant before running system_modify commands via Managed Sudo.`}
          control={
            <Switch
              disabled={readOnly}
              checked={sudo.requireApprovalForHighRisk}
              onCheckedChange={(checked) => {
                void updateSudoCmd({
                  environmentId,
                  input: { requireApprovalForHighRisk: checked },
                });
              }}
            />
          }
        />

        <SettingsRow
          title={gt`Allowed sudo commands (optional)`}
          description={gt`Comma-separated binary names (for example dpkg, systemctl, apt-get). Leave empty to allow all non-destructive commands.`}
          control={
            <div className="flex w-72 max-w-full items-center gap-1.5">
              <Input
                disabled={readOnly}
                // oxlint-disable-next-line t3code/no-untranslated-copy -- CLI binary names example.
                placeholder="dpkg, systemctl, apt-get"
                value={displayedAllowedCmds}
                onChange={(event) => setAllowedCmdsDraft(event.target.value)}
              />
              {!readOnly ? (
                <Button size="sm" variant="outline" onClick={handleSaveAllowedCommands}>
                  <T>Save</T>
                </Button>
              ) : null}
            </div>
          }
        />
      </SettingsSection>

      {unlockOpen ? (
        <UnlockSudoDialog
          environmentId={environmentId}
          ttlMinutes={Math.round(sudo.sessionTtlSeconds / 60)}
          onClose={() => setUnlockOpen(false)}
        />
      ) : null}
    </>
  );
}

function UnlockSudoDialog({
  environmentId,
  ttlMinutes,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly ttlMinutes: number;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const setPasswordCmd = useAtomCommand(vaultAtoms.setSudoPassword);
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);

  const handleUnlock = async () => {
    if (password.length === 0) return;
    setSaving(true);
    const res = await setPasswordCmd({ environmentId, input: { password } });
    setSaving(false);
    setPassword("");
    if (AsyncResult.isSuccess(res)) {
      toastManager.add({
        type: "success",
        title: gt`Managed Sudo unlocked for ${{ minutes: ttlMinutes }} minutes`,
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
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            <T>Unlock Managed Sudo</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Your password is encrypted in RAM only (never written to disk) and cleared
              automatically after <Var>{ttlMinutes}</Var> minutes.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="vault-sudo-unlock-form"
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              void handleUnlock();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="vault-sudo-password">
                <T>System sudo password</T>
              </Label>
              <Input
                id="vault-sudo-password"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoFocus
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="vault-sudo-unlock-form"
            disabled={saving || password.length === 0}
          >
            <T>Unlock session</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
