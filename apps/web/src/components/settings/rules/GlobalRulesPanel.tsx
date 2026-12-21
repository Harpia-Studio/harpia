import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  GlobalRulesTargetId,
  GlobalRulesTargetStatus,
} from "@harpia/contracts";
import { T, useGT } from "gt-react";
import { RefreshCwIcon, RotateCcwIcon, SaveIcon, UploadCloudIcon } from "lucide-react";
import { useState } from "react";

import { globalRulesEnvironment } from "../../../state/globalRules";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Switch } from "../../ui/switch";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";

const DRAFT_STORAGE_PREFIX = "harpia:global-rules-draft:";

function readStoredDraft(environmentId: EnvironmentId): string | null {
  try {
    return window.localStorage.getItem(`${DRAFT_STORAGE_PREFIX}${environmentId}`);
  } catch {
    return null;
  }
}

function writeStoredDraft(environmentId: EnvironmentId, value: string | null): void {
  try {
    const key = `${DRAFT_STORAGE_PREFIX}${environmentId}`;
    if (value === null) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function GlobalRulesPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();

  const canEdit = useAtomValue(globalRulesEnvironment.saveContent.permissionAtom(environmentId));
  const snapshotQuery = useEnvironmentQuery(
    globalRulesEnvironment.snapshot({ environmentId, input: {} }),
  );
  const saveContent = useAtomCommand(globalRulesEnvironment.saveContent, {
    reportFailure: false,
  });
  const syncTargets = useAtomCommand(globalRulesEnvironment.syncTargets, {
    reportFailure: false,
  });
  const updatePreferences = useAtomCommand(globalRulesEnvironment.updatePreferences, {
    reportFailure: false,
  });
  const restoreBackup = useAtomCommand(globalRulesEnvironment.restoreBackup, {
    reportFailure: false,
  });

  const [draftByEnv, setDraftByEnv] = useState<{
    readonly environmentId: EnvironmentId;
    readonly text: string | null;
  }>(() => ({
    environmentId,
    text: readStoredDraft(environmentId),
  }));
  const [saving, setSaving] = useState(false);
  const [syncingTarget, setSyncingTarget] = useState<GlobalRulesTargetId | "all" | null>(null);
  const [discardDialogOpen, setDiscardDialogOpen] = useState(false);

  const snapshot = snapshotQuery.data;
  const activeDraft =
    draftByEnv.environmentId === environmentId ? draftByEnv.text : readStoredDraft(environmentId);
  const serverContent = snapshot?.content ?? "";
  const editorValue = activeDraft ?? serverContent;
  const hasUnsavedChanges = activeDraft !== null && activeDraft !== serverContent;

  const setDraft = (nextText: string | null) => {
    setDraftByEnv({ environmentId, text: nextText });
    writeStoredDraft(environmentId, nextText);
  };

  const statusLabel = (status: GlobalRulesTargetStatus): string => {
    switch (status) {
      case "synced":
        return gt`Synced`;
      case "out_of_sync":
        return gt`Out of sync`;
      case "conflict":
        return gt`Conflict`;
      case "symlink":
        return gt`Symlink`;
      case "foreign_symlink":
        return gt`Foreign symlink`;
      case "missing":
        return gt`Missing`;
    }
  };

  const statusBadgeVariant = (
    status: GlobalRulesTargetStatus,
  ): "success" | "warning" | "error" | "secondary" => {
    switch (status) {
      case "synced":
      case "symlink":
        return "success";
      case "out_of_sync":
        return "warning";
      case "conflict":
      case "foreign_symlink":
        return "error";
      case "missing":
        return "secondary";
    }
  };

  const handleSave = (syncAfterSave: boolean) => {
    setSaving(true);
    void saveContent({
      environmentId,
      input: {
        content: editorValue,
        syncTargets: syncAfterSave,
      },
    }).then((result) => {
      setSaving(false);
      if (result._tag === "Success") {
        setDraft(null);
        const skippedConflicts = result.value.targets.filter(
          (target) =>
            target.enabled && (target.status === "conflict" || target.status === "foreign_symlink"),
        ).length;
        if (syncAfterSave && skippedConflicts > 0) {
          toastManager.add({
            type: "warning",
            title: gt`Global rules saved with skipped targets`,
            description: gt`${skippedConflicts} provider target(s) had external changes and were left untouched.`,
          });
        } else {
          toastManager.add({
            type: "success",
            title: syncAfterSave ? gt`Global rules saved and synced` : gt`Global rules saved`,
          });
        }
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to save global rules`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleSync = (targetId: GlobalRulesTargetId | "all", force: boolean) => {
    setSyncingTarget(targetId);
    void syncTargets({
      environmentId,
      input: {
        ...(targetId === "all" ? {} : { targetIds: [targetId] }),
        force,
      },
    }).then((result) => {
      setSyncingTarget(null);
      if (result._tag === "Success") {
        const skippedConflicts = result.value.targets.filter(
          (target) =>
            target.enabled && (target.status === "conflict" || target.status === "foreign_symlink"),
        ).length;
        if (targetId === "all" && !force && skippedConflicts > 0) {
          toastManager.add({
            type: "warning",
            title: gt`Synced with skipped conflicts`,
            description: gt`${skippedConflicts} provider target(s) had external changes. Use Backup & sync to overwrite safely.`,
          });
        } else {
          toastManager.add({
            type: "success",
            title: force ? gt`Backed up and synced rules` : gt`Global rules synced`,
          });
        }
      } else {
        toastManager.add({
          type: "error",
          title: gt`Sync blocked`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleToggleAutoSync = (autoSyncOnSave: boolean) => {
    void updatePreferences({
      environmentId,
      input: { autoSyncOnSave },
    }).then((result) => {
      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Failed to update sync preference`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleToggleTarget = (targetId: GlobalRulesTargetId, enabled: boolean) => {
    void updatePreferences({
      environmentId,
      input: { targetId, enabled },
    }).then((result) => {
      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Failed to update provider target`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleRestoreBackup = (targetId: GlobalRulesTargetId) => {
    setSyncingTarget(targetId);
    void restoreBackup({
      environmentId,
      input: { targetId },
    }).then((result) => {
      setSyncingTarget(null);
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Backup restored`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to restore backup`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleConfirmDiscard = () => {
    setDraft(null);
    setDiscardDialogOpen(false);
    snapshotQuery.refresh();
  };

  return (
    <>
      <SettingsSection
        {...searchableSetting("global-rules")}
        title={gt`Global agent rules`}
        description={
          snapshot
            ? `${gt`Canonical source:`} ${snapshot.sourcePath}`
            : gt`Edit ~/.agents/AGENTS.md once and sync safely to every supported coding agent.`
        }
        titleAction={
          <div className="flex items-center gap-2">
            {hasUnsavedChanges ? (
              <Badge variant="warning">
                <T>Unsaved draft</T>
              </Badge>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={snapshotQuery.isPending}
              onClick={() => {
                if (hasUnsavedChanges) {
                  setDiscardDialogOpen(true);
                } else {
                  snapshotQuery.refresh();
                }
              }}
            >
              <RefreshCwIcon className="size-3.5" />
              <T>Reload</T>
            </Button>
          </div>
        }
      >
        {snapshotQuery.error ? (
          <SettingsRow title={gt`Unable to load global rules`} description={snapshotQuery.error} />
        ) : null}

        <div className="flex flex-col gap-3 px-4 py-3">
          <Textarea
            rows={12}
            value={editorValue}
            disabled={!canEdit || snapshotQuery.isPending}
            onChange={(event) =>
              setDraft(event.target.value === serverContent ? null : event.target.value)
            }
            placeholder={gt`Write your global Markdown instructions for coding agents...`}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {hasUnsavedChanges ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={saving}
                  onClick={() => setDiscardDialogOpen(true)}
                >
                  <T>Discard draft</T>
                </Button>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || saving || !hasUnsavedChanges}
                onClick={() => handleSave(false)}
              >
                <SaveIcon className="size-3.5" />
                <T>Save</T>
              </Button>
              <Button
                size="xs"
                disabled={!canEdit || saving || syncingTarget !== null}
                onClick={() => (hasUnsavedChanges ? handleSave(true) : handleSync("all", false))}
              >
                <UploadCloudIcon className="size-3.5" />
                {hasUnsavedChanges ? <T>Save & sync enabled</T> : <T>Sync enabled</T>}
              </Button>
            </div>
          </div>
        </div>

        <SettingsRow
          title={gt`Auto-sync on save`}
          description={gt`Automatically update enabled provider files when saving ~/.agents/AGENTS.md. Externally edited files are never overwritten without confirmation.`}
          control={
            <Switch
              checked={snapshot?.autoSyncOnSave ?? true}
              disabled={!canEdit || !snapshot}
              onCheckedChange={handleToggleAutoSync}
              aria-label={gt`Auto-sync on save`}
            />
          }
        />
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("global-rules-targets")}
        title={gt`Provider rule targets`}
        description={gt`Symlinks pointing to ~/.agents/AGENTS.md are preserved automatically. Force syncing a conflicting file always creates a .harpia-backup first.`}
      >
        {snapshot?.targets.map((target) => {
          const isBusy = syncingTarget === target.id || syncingTarget === "all";
          const needsForce = target.status === "conflict" || target.status === "foreign_symlink";
          return (
            <SettingsRow
              key={target.id}
              title={
                <span className="flex flex-wrap items-center gap-2">
                  <span>{target.label}</span>
                  <Badge variant={statusBadgeVariant(target.status)}>
                    {statusLabel(target.status)}
                  </Badge>
                </span>
              }
              description={target.path}
              control={
                <div className="flex flex-wrap items-center gap-2">
                  <Switch
                    checked={target.enabled}
                    disabled={!canEdit || isBusy}
                    onCheckedChange={(checked) => handleToggleTarget(target.id, checked)}
                    aria-label={target.label}
                  />
                  {target.hasBackup ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canEdit || isBusy}
                      onClick={() => handleRestoreBackup(target.id)}
                    >
                      <RotateCcwIcon className="size-3.5" />
                      <T>Restore backup</T>
                    </Button>
                  ) : null}
                  {target.status !== "symlink" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canEdit || isBusy || target.status === "synced"}
                      onClick={() => handleSync(target.id, needsForce)}
                    >
                      {needsForce ? <T>Backup & sync</T> : <T>Sync</T>}
                    </Button>
                  ) : null}
                </div>
              }
            />
          );
        })}
      </SettingsSection>

      <Dialog open={discardDialogOpen} onOpenChange={setDiscardDialogOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Discard unsaved global rules draft?</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Your local edits in the editor have not been saved to ~/.agents/AGENTS.md yet.
                Discarding them will reload the version on disk.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDiscardDialogOpen(false)}>
              <T>Keep editing</T>
            </Button>
            <Button variant="destructive" onClick={handleConfirmDiscard}>
              <T>Discard draft</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
