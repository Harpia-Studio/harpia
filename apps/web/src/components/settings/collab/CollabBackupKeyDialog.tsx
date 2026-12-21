import type { CollabBackupKeyExportResult } from "@harpia/contracts";
import { T } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
} from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "../../ui/alert";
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

export function CollabBackupKeyDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly busy: boolean;
  readonly error: string | null;
  readonly backupExport: CollabBackupKeyExportResult | null;
}) {
  const { open, onOpenChange, busy, error, backupExport } = props;
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setRevealed(false);
      setCopied(false);
    }
  };

  const handleDownloadBackupFile = () => {
    if (!backupExport) return;
    const contents = [
      "# Harpia Collab Backup Key (Zero-Knowledge PQC Identity)",
      `# Identity: ${backupExport.displayName} (${backupExport.role})`,
      `# Server: ${backupExport.serverUrl}`,
      `# Key ID: ${backupExport.keyId}`,
      `# Exported: ${backupExport.exportedAt}`,
      "# Keep this file in a password manager or encrypted drive (e.g. ProtonDrive).",
      "# Anyone with this key can act as your Collab identity and decrypt your threads.",
      "",
      backupExport.backupKey,
      "",
    ].join("\n");
    const blob = new Blob([contents], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = backupExport.suggestedFilename;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const handleCopy = () => {
    if (!backupExport) return;
    void navigator.clipboard.writeText(backupExport.backupKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Save Your Collab Backup Key</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Harpia Collab is zero-knowledge end-to-end encrypted. Your private keys never leave
              your device.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            <Alert variant="warning" size="compact" controlAlignment="first-line">
              <AlertTriangleIcon />
              <AlertTitle>
                <T>Store this key in a safe place right now</T>
              </AlertTitle>
              <AlertDescription>
                <T>
                  If this machine is lost, wiped, or disconnected without this Backup Key, you
                  cannot recover your identity or decrypt private threads. Save it in a password
                  manager or encrypted drive, and never commit it to git.
                </T>
              </AlertDescription>
            </Alert>

            {error ? (
              <Alert variant="error" size="compact">
                <AlertTriangleIcon />
                <AlertDescription>
                  <span className="break-all">{error}</span>
                </AlertDescription>
              </Alert>
            ) : busy || !backupExport ? (
              <div className="py-4 text-center text-xs text-muted-foreground">
                <T>Exporting encrypted identity bundle...</T>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-3 rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5 text-xs">
                  <div className="min-w-0">
                    <div className="text-2xs text-muted-foreground">
                      <T>Identity</T>
                    </div>
                    <div className="truncate font-medium text-foreground">
                      {backupExport.displayName} ({backupExport.role})
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-2xs text-muted-foreground">
                      <T>Server</T>
                    </div>
                    <div className="truncate font-mono text-2xs text-foreground">
                      {backupExport.serverUrl}
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-foreground">
                      <T>Backup Key</T>
                    </span>
                    <Button size="xs" variant="ghost" onClick={() => setRevealed((prev) => !prev)}>
                      {revealed ? (
                        <EyeOffIcon className="size-3.5" />
                      ) : (
                        <EyeIcon className="size-3.5" />
                      )}
                      {revealed ? <T>Hide</T> : <T>Reveal</T>}
                    </Button>
                  </div>
                  <div className="max-h-28 overflow-auto rounded-md border border-border/60 bg-muted/40 p-2.5 font-mono text-2xs break-all text-foreground select-all">
                    {revealed
                      ? backupExport.backupKey
                      : `${backupExport.backupKey.slice(0, 22)}${"•".repeat(48)}`}
                  </div>
                </div>
              </div>
            )}
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button
            size="sm"
            variant="outline"
            disabled={!backupExport}
            onClick={handleDownloadBackupFile}
          >
            <DownloadIcon className="size-3.5" />
            <T>Download Key File</T>
          </Button>
          <Button size="sm" disabled={!backupExport} onClick={handleCopy}>
            {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            {copied ? <T>Copied</T> : <T>Copy Backup Key</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
