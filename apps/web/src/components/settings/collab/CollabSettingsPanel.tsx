import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@harpia/client-runtime/state/runtime";
import type {
  CollabBackupKeyExportResult,
  CollabHostExposure,
  EnvironmentId,
} from "@harpia/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  Link2Icon,
  PlayIcon,
  RefreshCwIcon,
  ServerIcon,
  ShieldCheckIcon,
  SquareIcon,
  TerminalIcon,
  Trash2Icon,
  UploadIcon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { collabEnvironment } from "../../../state/collab";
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
import { Textarea } from "../../ui/textarea";

type CollabTab = "host" | "team" | "remote";

export function CollabSettingsPanel(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { environmentId } = props;

  const statusResult = useAtomValue(collabEnvironment.status({ environmentId, input: {} }));
  const hostStatusResult = useAtomValue(collabEnvironment.hostStatus({ environmentId, input: {} }));
  const membersResult = useAtomValue(collabEnvironment.members({ environmentId, input: {} }));

  const runConnect = (args: Parameters<typeof collabEnvironment.connect.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.connect, args);
  const runDisconnect = (args: Parameters<typeof collabEnvironment.disconnect.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.disconnect, args);
  const runExportBackupKey = (args: Parameters<typeof collabEnvironment.exportBackupKey.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.exportBackupKey, args);
  const runRestoreBackupKey = (
    args: Parameters<typeof collabEnvironment.restoreBackupKey.run>[1],
  ) => runAtomCommand(appAtomRegistry, collabEnvironment.restoreBackupKey, args);
  const runRevokeMember = (args: Parameters<typeof collabEnvironment.revokeMember.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.revokeMember, args);
  const runHostStart = (args: Parameters<typeof collabEnvironment.hostStart.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.hostStart, args);
  const runHostStop = (args: Parameters<typeof collabEnvironment.hostStop.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.hostStop, args);

  const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
  const hostStatus = AsyncResult.isSuccess(hostStatusResult) ? hostStatusResult.value : null;
  const members = AsyncResult.isSuccess(membersResult) ? membersResult.value : [];
  const sessionFailed = Boolean(status?.connected) && AsyncResult.isFailure(membersResult);

  const [tab, setTab] = useState<CollabTab>("host");
  const [showLogs, setShowLogs] = useState(false);

  const [hostHydrated, setHostHydrated] = useState(false);
  const [hostBind, setHostBind] = useState("0.0.0.0");
  const [hostPort, setHostPort] = useState("4773");
  const [exposure, setExposure] = useState<CollabHostExposure>("tailscale");
  const [autoStart, setAutoStart] = useState(true);
  if (!hostHydrated && hostStatus) {
    setHostHydrated(true);
    setHostBind(hostStatus.host);
    setHostPort(String(hostStatus.port));
    setExposure(hostStatus.exposure);
    setAutoStart(hostStatus.autoStart);
  }
  const [ngrokDomain, setNgrokDomain] = useState("");
  const [hostAdminName, setHostAdminName] = useState("");
  const [hostBusy, setHostBusy] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [mode, setMode] = useState<"invite" | "bootstrap" | "restore">("invite");
  const [serverUrl, setServerUrl] = useState("http://127.0.0.1:4773");
  const [displayName, setDisplayName] = useState("");
  const [token, setToken] = useState("");
  const [backupKeyInput, setBackupKeyInput] = useState("");
  const [restoreServerOverride, setRestoreServerOverride] = useState("");
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const backupFileInputRef = useRef<HTMLInputElement>(null);

  const [backupDialogOpen, setBackupDialogOpen] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupExport, setBackupExport] = useState<CollabBackupKeyExportResult | null>(null);
  const [backupRevealed, setBackupRevealed] = useState(false);
  const [copiedBackupKey, setCopiedBackupKey] = useState(false);

  const [copiedWizard, setCopiedWizard] = useState(false);

  const wizardCmd = "node apps/collab-server/src/bin.ts setup";

  const refreshHost = () => {
    appAtomRegistry.refresh(collabEnvironment.hostStatus({ environmentId, input: {} }));
  };

  const handleHostStart = async () => {
    setHostBusy(true);
    setHostError(null);
    const parsedPort = Number(hostPort);
    const exit = await runHostStart({
      environmentId,
      input: {
        host: hostBind.trim() || "0.0.0.0",
        port: Number.isInteger(parsedPort) && parsedPort >= 1024 ? parsedPort : 4773,
        exposure,
        autoStart,
        ngrokDomain: ngrokDomain.trim(),
        ...(hostAdminName.trim() ? { autoConnectAdminDisplayName: hostAdminName.trim() } : {}),
      },
    });
    setHostBusy(false);
    if (exit._tag === "Failure") {
      setHostError(String(exit.cause));
    } else if (exit.value.error) {
      setHostError(exit.value.error);
    }
  };

  const handleHostStop = async () => {
    setHostBusy(true);
    setHostError(null);
    const exit = await runHostStop({ environmentId, input: {} });
    setHostBusy(false);
    if (exit._tag === "Failure") {
      setHostError(String(exit.cause));
    }
  };

  const handleConnect = async () => {
    setConnectBusy(true);
    setConnectError(null);
    if (mode === "restore") {
      const exit = await runRestoreBackupKey({
        environmentId,
        input: {
          backupKey: backupKeyInput.trim(),
          ...(restoreServerOverride.trim()
            ? { serverUrlOverride: restoreServerOverride.trim() }
            : {}),
        },
      });
      setConnectBusy(false);
      if (exit._tag === "Failure") {
        setConnectError(String(exit.cause));
      } else {
        setBackupKeyInput("");
        setRestoreServerOverride("");
        setTab("team");
      }
      return;
    }
    const exit = await runConnect({
      environmentId,
      input: {
        serverUrl: serverUrl.trim(),
        displayName: displayName.trim(),
        token: token.trim(),
        mode,
      },
    });
    setConnectBusy(false);
    if (exit._tag === "Failure") {
      setConnectError(String(exit.cause));
    } else {
      setToken("");
      setTab("team");
    }
  };

  const handleOpenBackupModal = async () => {
    setBackupDialogOpen(true);
    setBackupBusy(true);
    setBackupError(null);
    setBackupRevealed(false);
    setCopiedBackupKey(false);
    const exit = await runExportBackupKey({ environmentId, input: {} });
    setBackupBusy(false);
    if (exit._tag === "Failure") {
      setBackupError(String(exit.cause));
    } else {
      setBackupExport(exit.value);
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

  const handleTokenChange = (raw: string) => {
    const trimmed = raw.trim();
    if (mode === "invite" && trimmed.startsWith("harpia-collab://")) {
      try {
        const parsed = new URL(trimmed);
        const extractedServer = parsed.searchParams.get("server")?.trim();
        const extractedToken = parsed.searchParams.get("token")?.trim();
        if (extractedServer) setServerUrl(extractedServer);
        if (extractedToken) {
          setToken(extractedToken);
          return;
        }
      } catch {
        // fall through to raw value
      }
    }
    setToken(raw);
  };

  const isRunning = hostStatus?.running === true;

  return (
    <div className="space-y-4">
      {/* Live status hero bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden
            className={`size-2.5 shrink-0 rounded-full ${
              isRunning ? "bg-success ring-4 ring-success/20" : "bg-muted-foreground/40"
            }`}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-foreground">
                {isRunning ? <T>Server Online</T> : <T>Server Offline</T>}
              </span>
              {status?.connected ? (
                <Badge variant="secondary">
                  {status.displayName} · {status.role === "admin" ? gt`Admin` : gt`Member`}
                </Badge>
              ) : null}
            </div>
            {isRunning && hostStatus ? (
              <div className="truncate font-mono text-2xs text-muted-foreground">
                {hostStatus.publicUrl}
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {isRunning && hostStatus ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void navigator.clipboard.writeText(hostStatus.publicUrl);
                setCopiedUrl(true);
                setTimeout(() => setCopiedUrl(false), 1600);
              }}
            >
              {copiedUrl ? (
                <CheckIcon className="size-3.5 text-success" />
              ) : (
                <CopyIcon className="size-3.5" />
              )}
              <T>Copy URL</T>
            </Button>
          ) : null}
          {isRunning ? (
            <Button
              size="xs"
              variant="outline"
              disabled={hostBusy}
              onClick={() => void handleHostStop()}
            >
              <SquareIcon className="size-3.5" />
              <T>Stop</T>
            </Button>
          ) : (
            <Button size="xs" disabled={hostBusy} onClick={() => void handleHostStart()}>
              <PlayIcon className="size-3.5" />
              <T>Start Server</T>
            </Button>
          )}
        </div>
      </div>

      {/* Segmented tabs */}
      <div className="flex items-center gap-1 border-b border-border pb-2">
        <Button
          size="xs"
          variant={tab === "host" ? "secondary" : "ghost"}
          onClick={() => setTab("host")}
        >
          <ServerIcon className="size-3.5" />
          <T>This Machine</T>
        </Button>
        <Button
          size="xs"
          variant={tab === "team" ? "secondary" : "ghost"}
          onClick={() => setTab("team")}
        >
          <UsersIcon className="size-3.5" />
          <T>Team & Invites</T>
          {members.length > 0 ? <Badge variant="outline">{members.length}</Badge> : null}
        </Button>
        <Button
          size="xs"
          variant={tab === "remote" ? "secondary" : "ghost"}
          onClick={() => setTab("remote")}
        >
          <Link2Icon className="size-3.5" />
          <T>Join / Remote</T>
        </Button>
      </div>

      {/* Tab 1: Host on this machine */}
      {tab === "host" ? (
        <div className="space-y-4 rounded-xl border border-border bg-card p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground">
                <T>Network</T>
              </span>
              <div className="flex items-center gap-1">
                {(["local", "tailscale", "ngrok"] as const).map((opt) => {
                  const ready =
                    opt === "local" ||
                    (opt === "tailscale" && hostStatus?.tailscaleAvailable) ||
                    (opt === "ngrok" && hostStatus?.ngrokAvailable);
                  return (
                    <Button
                      key={opt}
                      size="xs"
                      variant={exposure === opt ? "secondary" : "ghost"}
                      onClick={() => setExposure(opt)}
                    >
                      <span
                        aria-hidden
                        className={`size-1.5 rounded-full ${
                          ready ? "bg-success" : "bg-muted-foreground/30"
                        }`}
                      />
                      {opt === "local"
                        ? gt`Local`
                        : opt === "tailscale"
                          ? gt`Tailscale`
                          : gt`ngrok`}
                    </Button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground">
                <T>Bind IP</T>
              </span>
              <Input
                size="sm"
                value={hostBind}
                onChange={(e) => setHostBind(e.target.value)}
                placeholder="0.0.0.0"
              />
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground">
                <T>Port</T>
              </span>
              <Input
                size="sm"
                value={hostPort}
                onChange={(e) => setHostPort(e.target.value)}
                placeholder="4773"
              />
            </div>
          </div>

          {exposure === "ngrok" ? (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground">
                <T>ngrok Domain (optional)</T>
              </span>
              <Input
                size="sm"
                value={ngrokDomain}
                onChange={(e) => setNgrokDomain(e.target.value)}
                placeholder={gt`collab.example.ngrok-free.app`}
              />
            </div>
          ) : null}

          {!status?.connected ? (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground">
                <T>Admin Name</T>
              </span>
              <Input
                size="sm"
                value={hostAdminName}
                onChange={(e) => setHostAdminName(e.target.value)}
                placeholder={gt`Your name`}
              />
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={autoStart}
                onChange={(e) => setAutoStart(e.target.checked)}
              />
              <T>Auto-start with Harpia</T>
            </label>

            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                variant={showLogs ? "secondary" : "outline"}
                onClick={() => {
                  setShowLogs((prev) => !prev);
                  refreshHost();
                }}
              >
                <TerminalIcon className="size-3.5" />
                <T>Logs</T>
                {hostStatus && hostStatus.logs.length > 0 ? (
                  <Badge variant="outline">{hostStatus.logs.length}</Badge>
                ) : null}
              </Button>
              <Button size="xs" disabled={hostBusy} onClick={() => void handleHostStart()}>
                <PlayIcon className="size-3.5" />
                {isRunning ? <T>Apply & Restart</T> : <T>Start</T>}
              </Button>
            </div>
          </div>

          {hostError ? (
            <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <AlertTriangleIcon className="size-3.5 shrink-0" />
              <span className="break-all">{hostError}</span>
            </div>
          ) : null}

          {showLogs ? (
            <div className="space-y-2 rounded-lg border border-border bg-background/80 p-3">
              <div className="flex items-center justify-between">
                <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <T>Server Logs</T>
                </span>
                <Button size="xs" variant="ghost" onClick={refreshHost}>
                  <RefreshCwIcon className="size-3" />
                  <T>Refresh</T>
                </Button>
              </div>
              <pre className="max-h-48 overflow-y-auto font-mono text-2xs leading-relaxed text-muted-foreground">
                {hostStatus && hostStatus.logs.length > 0
                  ? hostStatus.logs.join("\n")
                  : gt`No log entries yet.`}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Tab 2: Team & Invites */}
      {tab === "team" ? (
        <div className="space-y-4 rounded-xl border border-border bg-card p-4">
          {!status?.connected ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                <T>Not connected to a Collab server yet.</T>
              </span>
              <Button size="xs" variant="outline" onClick={() => setTab("remote")}>
                <T>Connect</T>
              </Button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-foreground">{status.displayName}</span>
                    <Badge variant="secondary">{status.role}</Badge>
                  </div>
                  <div className="truncate font-mono text-2xs text-muted-foreground">
                    {status.serverUrl} · {status.keyId}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button size="xs" variant="outline" onClick={() => void handleOpenBackupModal()}>
                    <ShieldCheckIcon className="size-3.5" />
                    <T>Backup Key</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void runDisconnect({ environmentId, input: {} })}
                  >
                    <T>Disconnect</T>
                  </Button>
                </div>
              </div>

              {sessionFailed ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">
                  <div className="flex items-center gap-2">
                    <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" />
                    <span>
                      <T>
                        Session mismatch with current server. Disconnect and reconnect to refresh
                        credentials.
                      </T>
                    </span>
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      void runDisconnect({ environmentId, input: {} });
                      setTab("host");
                    }}
                  >
                    <T>Reset Session</T>
                  </Button>
                </div>
              ) : null}

              {status.role === "admin" ? (
                <AdminInvitesSection environmentId={environmentId} onInviteCreated={refreshHost} />
              ) : null}

              <div className="space-y-1.5">
                <h4 className="text-xs font-semibold text-foreground">
                  <T>Members</T> ({members.length})
                </h4>
                <div className="divide-y divide-border rounded-md border border-border">
                  {members.length === 0 ? (
                    <div className="px-3 py-2 text-xs text-muted-foreground">
                      <T>No members loaded.</T>
                    </div>
                  ) : (
                    members.map((m) => (
                      <div
                        key={m.userId}
                        className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                      >
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-foreground">{m.displayName}</span>
                          <Badge variant={m.role === "admin" ? "secondary" : "outline"}>
                            {m.role}
                          </Badge>
                          <code className="font-mono text-2xs text-muted-foreground">
                            {m.keyId}
                          </code>
                        </div>
                        {status.role === "admin" && m.role !== "admin" ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            aria-label={gt`Revoke member`}
                            onClick={() =>
                              void runRevokeMember({ environmentId, input: { userId: m.userId } })
                            }
                          >
                            <Trash2Icon className="size-3.5 text-destructive" />
                          </Button>
                        ) : null}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      ) : null}

      {/* Tab 3: Join / Remote deploy */}
      {tab === "remote" ? (
        <div className="space-y-4">
          <div className="space-y-3 rounded-xl border border-border bg-card p-4">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="xs"
                variant={mode === "invite" ? "secondary" : "ghost"}
                onClick={() => {
                  setMode("invite");
                  setConnectError(null);
                }}
              >
                <Link2Icon className="size-3.5" />
                <T>Join with Invite</T>
              </Button>
              <Button
                size="xs"
                variant={mode === "bootstrap" ? "secondary" : "ghost"}
                onClick={() => {
                  setMode("bootstrap");
                  setConnectError(null);
                }}
              >
                <ServerIcon className="size-3.5" />
                <T>Admin Bootstrap</T>
              </Button>
              <Button
                size="xs"
                variant={mode === "restore" ? "secondary" : "ghost"}
                onClick={() => {
                  setMode("restore");
                  setConnectError(null);
                }}
              >
                <KeyRoundIcon className="size-3.5" />
                <T>Restore Backup Key</T>
              </Button>
            </div>

            {mode === "restore" ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>
                    <T>
                      Paste a saved Harpia Collab Backup Key or load a .harpia-collab-key file to
                      restore your identity and thread decryption keys.
                    </T>
                  </span>
                  <input
                    ref={backupFileInputRef}
                    type="file"
                    accept=".harpia-collab-key,.txt,text/plain"
                    className="hidden"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (!file) return;
                      void file.text().then((text) => {
                        setBackupKeyInput(text.trim());
                        setConnectError(null);
                      });
                      event.target.value = "";
                    }}
                  />
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => backupFileInputRef.current?.click()}
                  >
                    <UploadIcon className="size-3.5" />
                    <T>Load Key File</T>
                  </Button>
                </div>

                <Textarea
                  rows={3}
                  value={backupKeyInput}
                  onChange={(e) => setBackupKeyInput(e.target.value)}
                  placeholder={gt`Paste hcb_backup_v1_... key here`}
                />

                <Input
                  size="sm"
                  value={restoreServerOverride}
                  onChange={(e) => setRestoreServerOverride(e.target.value)}
                  placeholder={gt`Server URL override (optional, defaults to URL inside backup key)`}
                />
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Input
                    size="sm"
                    value={serverUrl}
                    onChange={(e) => setServerUrl(e.target.value)}
                    placeholder={gt`Server URL (e.g. http://100.x.y.z:4773)`}
                  />
                  <Input
                    size="sm"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder={gt`Your name`}
                  />
                </div>

                <Input
                  size="sm"
                  value={token}
                  onChange={(e) => handleTokenChange(e.target.value)}
                  placeholder={
                    mode === "bootstrap"
                      ? gt`Paste first-boot bootstrap token`
                      : gt`Paste harpia-collab://invite?... link`
                  }
                />
              </>
            )}

            {connectError ? (
              <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <AlertTriangleIcon className="size-3.5 shrink-0" />
                <span className="break-all">{connectError}</span>
              </div>
            ) : null}

            <Button
              size="sm"
              disabled={
                connectBusy ||
                (mode === "restore"
                  ? !backupKeyInput.trim()
                  : !serverUrl.trim() || !displayName.trim() || !token.trim())
              }
              onClick={() => void handleConnect()}
            >
              <KeyRoundIcon className="size-3.5" />
              {mode === "restore"
                ? gt`Restore & Connect`
                : mode === "bootstrap"
                  ? gt`Initialize Admin`
                  : gt`Join Server`}
            </Button>
          </div>

          <div className="space-y-2 rounded-xl border border-border bg-card p-4 text-xs">
            <div className="font-semibold text-foreground">
              <T>Self-host on another machine</T>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
              <code className="truncate font-mono text-foreground">{wizardCmd}</code>
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  void navigator.clipboard.writeText(wizardCmd);
                  setCopiedWizard(true);
                  setTimeout(() => setCopiedWizard(false), 1800);
                }}
              >
                {copiedWizard ? (
                  <CheckIcon className="size-3.5 text-success" />
                ) : (
                  <CopyIcon className="size-3.5" />
                )}
                <T>Copy</T>
              </Button>
            </div>
            <p className="text-2xs text-muted-foreground">
              <T>
                Configures IP, port, auto-restart, and boot persistence (systemd, launchd, Docker).
              </T>
            </p>
          </div>
        </div>
      ) : null}

      <Dialog
        open={backupDialogOpen}
        onOpenChange={(open) => {
          setBackupDialogOpen(open);
          if (!open) {
            setBackupRevealed(false);
            setCopiedBackupKey(false);
          }
        }}
      >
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
            <div className="flex items-start gap-2.5 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-foreground">
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
              <div className="space-y-1">
                <p className="font-semibold">
                  <T>Store this key in a safe place right now</T>
                </p>
                <p className="text-muted-foreground">
                  <T>
                    If this machine is lost, wiped, or corrupted without this Backup Key, you cannot
                    recover your Admin access or decrypt private threads. Save it in a password
                    manager (1Password, Bitwarden, Proton Pass) or an encrypted drive (ProtonDrive).
                    Never commit it to git or share it in chat.
                  </T>
                </p>
              </div>
            </div>

            {backupError ? (
              <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <AlertTriangleIcon className="size-3.5 shrink-0" />
                <span className="break-all">{backupError}</span>
              </div>
            ) : backupBusy || !backupExport ? (
              <div className="py-4 text-center text-xs text-muted-foreground">
                <T>Exporting encrypted identity bundle...</T>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs">
                  <div>
                    <div className="text-2xs text-muted-foreground">
                      <T>Identity</T>
                    </div>
                    <div className="font-medium text-foreground">
                      {backupExport.displayName} ({backupExport.role})
                    </div>
                  </div>
                  <div>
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
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => setBackupRevealed((prev) => !prev)}
                    >
                      {backupRevealed ? (
                        <EyeOffIcon className="size-3.5" />
                      ) : (
                        <EyeIcon className="size-3.5" />
                      )}
                      {backupRevealed ? <T>Hide</T> : <T>Reveal</T>}
                    </Button>
                  </div>
                  <div className="max-h-28 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-2xs break-all text-foreground select-all">
                    {backupRevealed
                      ? backupExport.backupKey
                      : `${backupExport.backupKey.slice(0, 22)}${"•".repeat(48)}`}
                  </div>
                </div>
              </div>
            )}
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
            <Button
              size="sm"
              disabled={!backupExport}
              onClick={() => {
                if (!backupExport) return;
                void navigator.clipboard.writeText(backupExport.backupKey);
                setCopiedBackupKey(true);
                setTimeout(() => setCopiedBackupKey(false), 1800);
              }}
            >
              {copiedBackupKey ? (
                <CheckIcon className="size-3.5 text-success" />
              ) : (
                <CopyIcon className="size-3.5" />
              )}
              {copiedBackupKey ? <T>Copied</T> : <T>Copy Backup Key</T>}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}

function AdminInvitesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly onInviteCreated: () => void;
}) {
  const gt = useGT();
  const { environmentId, onInviteCreated } = props;
  const invitesResult = useAtomValue(collabEnvironment.invites({ environmentId, input: {} }));
  const invites = AsyncResult.isSuccess(invitesResult) ? invitesResult.value : [];

  const runCreateInvite = (args: Parameters<typeof collabEnvironment.createInvite.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.createInvite, args);
  const runRevokeInvite = (args: Parameters<typeof collabEnvironment.revokeInvite.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.revokeInvite, args);

  const [inviteLabel, setInviteLabel] = useState("");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [generatedUri, setGeneratedUri] = useState<string | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);

  const handleCreateInvite = async () => {
    setInviteBusy(true);
    setInviteError(null);
    const exit = await runCreateInvite({
      environmentId,
      input: { label: inviteLabel.trim() || gt`Teammate` },
    });
    setInviteBusy(false);
    if (exit._tag === "Success") {
      setGeneratedUri(exit.value.inviteUri);
      setInviteLabel("");
      onInviteCreated();
    } else {
      setInviteError(String(exit.cause));
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          size="sm"
          className="max-w-xs"
          value={inviteLabel}
          onChange={(e) => setInviteLabel(e.target.value)}
          placeholder={gt`Teammate name`}
        />
        <Button size="sm" disabled={inviteBusy} onClick={() => void handleCreateInvite()}>
          <UserPlusIcon className="size-3.5" />
          <T>Generate Invite</T>
        </Button>
      </div>

      {inviteError ? (
        <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertTriangleIcon className="size-3.5 shrink-0" />
          <span className="break-all">{inviteError}</span>
        </div>
      ) : null}

      {generatedUri ? (
        <div className="flex items-center justify-between gap-2 rounded-md border border-success/40 bg-success/10 p-2.5">
          <code className="truncate font-mono text-xs text-foreground">{generatedUri}</code>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              void navigator.clipboard.writeText(generatedUri);
              setCopiedUri(true);
              setTimeout(() => setCopiedUri(false), 1800);
            }}
          >
            {copiedUri ? (
              <CheckIcon className="size-3.5 text-success" />
            ) : (
              <CopyIcon className="size-3.5" />
            )}
            <T>Copy</T>
          </Button>
        </div>
      ) : null}

      {invites.length > 0 ? (
        <div className="divide-y divide-border rounded-md border border-border">
          {invites.map((inv) => (
            <div
              key={inv.inviteId}
              className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <div className="flex items-center gap-2">
                <span className="font-medium text-foreground">{inv.label}</span>
                <Badge variant="outline">
                  {inv.revokedAt ? gt`Revoked` : inv.usedAt ? gt`Used` : gt`Pending`}
                </Badge>
              </div>
              {!inv.revokedAt && !inv.usedAt ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    void runRevokeInvite({
                      environmentId,
                      input: { inviteId: inv.inviteId },
                    })
                  }
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
