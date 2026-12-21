import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@harpia/client-runtime/state/runtime";
import type {
  CollabBackupKeyExportResult,
  CollabHostStatus,
  CollabMember,
  CollabStatusSnapshot,
  EnvironmentId,
} from "@harpia/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  InfoIcon,
  KeyRoundIcon,
  Link2Icon,
  LogOutIcon,
  ServerIcon,
  ShieldCheckIcon,
  SquareIcon,
  Trash2Icon,
  UploadIcon,
  UserPlusIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { collabEnvironment } from "../../../state/collab";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../ui/alert";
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
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import { Input } from "../../ui/input";
import { Textarea } from "../../ui/textarea";
import { SettingsGroup } from "../SettingsGroup";
import { SettingsSection } from "../settingsLayout";
import { CollabBackupKeyDialog } from "./CollabBackupKeyDialog";
import { CollabHostConfigForm } from "./CollabHostConfigForm";
import {
  formatServerHostLabel,
  parseCollabInviteUri,
  resolveCollabViewMode,
} from "./collabSettings.logic";

type DisconnectedTab = "join" | "host";
type JoinMode = "invite" | "bootstrap" | "restore";

const SELF_HOST_WIZARD_CMD = "node apps/collab-server/src/bin.ts setup";

export function CollabSettingsPanel(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { environmentId } = props;

  const statusResult = useAtomValue(collabEnvironment.status({ environmentId, input: {} }));
  const hostStatusResult = useAtomValue(collabEnvironment.hostStatus({ environmentId, input: {} }));
  const membersResult = useAtomValue(collabEnvironment.members({ environmentId, input: {} }));

  const runDisconnect = (args: Parameters<typeof collabEnvironment.disconnect.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.disconnect, args);
  const runExportBackupKey = (args: Parameters<typeof collabEnvironment.exportBackupKey.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.exportBackupKey, args);
  const runHostStop = (args: Parameters<typeof collabEnvironment.hostStop.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.hostStop, args);

  const [backupDialogOpen, setBackupDialogOpen] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupExport, setBackupExport] = useState<CollabBackupKeyExportResult | null>(null);

  const [disconnectDialogOpen, setDisconnectDialogOpen] = useState(false);
  const [disconnectBusy, setDisconnectBusy] = useState(false);
  const [hostStopBusy, setHostStopBusy] = useState(false);

  const refreshHost = () => {
    appAtomRegistry.refresh(collabEnvironment.hostStatus({ environmentId, input: {} }));
  };

  const handleOpenBackupModal = async () => {
    setBackupDialogOpen(true);
    setBackupBusy(true);
    setBackupError(null);
    const exit = await runExportBackupKey({ environmentId, input: {} });
    setBackupBusy(false);
    if (exit._tag === "Failure") {
      setBackupError(String(exit.cause));
    } else {
      setBackupExport(exit.value);
    }
  };

  const handleConfirmDisconnect = async () => {
    setDisconnectBusy(true);
    await runDisconnect({ environmentId, input: {} });
    setDisconnectBusy(false);
    setDisconnectDialogOpen(false);
  };

  const handleStopLocalHost = async () => {
    setHostStopBusy(true);
    await runHostStop({ environmentId, input: {} });
    setHostStopBusy(false);
    refreshHost();
  };

  if (AsyncResult.isInitial(statusResult)) {
    return (
      <div className="space-y-6">
        <SettingsSection id="collab-connection" title={gt`Collab Server`}>
          <div className="px-4 py-4 text-xs text-muted-foreground">
            <T>Loading Collab connection...</T>
          </div>
        </SettingsSection>
      </div>
    );
  }

  const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
  const hostStatus = AsyncResult.isSuccess(hostStatusResult) ? hostStatusResult.value : null;
  const members = AsyncResult.isSuccess(membersResult) ? membersResult.value : [];
  const membersLoading = AsyncResult.isInitial(membersResult);
  const sessionFailed = Boolean(status?.connected) && AsyncResult.isFailure(membersResult);
  const viewMode = resolveCollabViewMode(status, hostStatus);

  return (
    <div className="space-y-6">
      {viewMode === "disconnected" || !status?.connected ? (
        <CollabDisconnectedView
          environmentId={environmentId}
          hostStatus={hostStatus}
          hostStopBusy={hostStopBusy}
          onRefreshHost={refreshHost}
          onStopLocalHost={handleStopLocalHost}
        />
      ) : (
        <CollabConnectedView
          environmentId={environmentId}
          status={status}
          hostStatus={hostStatus}
          members={members}
          membersLoading={membersLoading}
          sessionFailed={sessionFailed}
          isLocalHost={viewMode === "connected-local"}
          hostStopBusy={hostStopBusy}
          onRefreshHost={refreshHost}
          onOpenBackupModal={() => void handleOpenBackupModal()}
          onRequestDisconnect={() => setDisconnectDialogOpen(true)}
          onResetSession={() => void runDisconnect({ environmentId, input: {} })}
          onStopLocalHost={() => void handleStopLocalHost()}
        />
      )}

      <CollabBackupKeyDialog
        open={backupDialogOpen}
        onOpenChange={setBackupDialogOpen}
        busy={backupBusy}
        error={backupError}
        backupExport={backupExport}
      />

      <AlertDialog open={disconnectDialogOpen} onOpenChange={setDisconnectDialogOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Disconnect from Collab server?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This removes your local Collab credentials from this device. Make sure you have
                saved your Backup Key if you want to restore this identity later.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button size="sm" variant="outline" disabled={disconnectBusy}>
                  <T>Cancel</T>
                </Button>
              }
            />
            <Button
              size="sm"
              variant="outline"
              disabled={disconnectBusy}
              onClick={() => {
                setDisconnectDialogOpen(false);
                void handleOpenBackupModal();
              }}
            >
              <ShieldCheckIcon className="size-3.5" />
              <T>Backup Key</T>
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={disconnectBusy}
              onClick={() => void handleConfirmDisconnect()}
            >
              <LogOutIcon className="size-3.5" />
              <T>Disconnect</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

function CollabConnectedView(props: {
  readonly environmentId: EnvironmentId;
  readonly status: CollabStatusSnapshot;
  readonly hostStatus: CollabHostStatus | null;
  readonly members: readonly CollabMember[];
  readonly membersLoading: boolean;
  readonly sessionFailed: boolean;
  readonly isLocalHost: boolean;
  readonly hostStopBusy: boolean;
  readonly onRefreshHost: () => void;
  readonly onOpenBackupModal: () => void;
  readonly onRequestDisconnect: () => void;
  readonly onResetSession: () => void;
  readonly onStopLocalHost: () => void;
}) {
  const gt = useGT();
  const {
    environmentId,
    status,
    hostStatus,
    members,
    membersLoading,
    sessionFailed,
    isLocalHost,
    hostStopBusy,
    onRefreshHost,
    onOpenBackupModal,
    onRequestDisconnect,
    onResetSession,
    onStopLocalHost,
  } = props;

  const runRevokeMember = (args: Parameters<typeof collabEnvironment.revokeMember.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.revokeMember, args);

  const [copiedUrl, setCopiedUrl] = useState(false);
  const [localConfigOpen, setLocalConfigOpen] = useState(false);

  const activeServerUrl = status.serverUrl ?? hostStatus?.publicUrl ?? "";
  const serverHostLabel = formatServerHostLabel(activeServerUrl);
  const roleLabel = status.role === "admin" ? gt`Admin` : gt`Member`;
  const hasSeparateLocalHostRunning = !isLocalHost && hostStatus?.running === true;

  const handleCopyServerUrl = () => {
    if (!activeServerUrl) return;
    void navigator.clipboard.writeText(activeServerUrl);
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 1600);
  };

  return (
    <div className="space-y-6">
      <SettingsSection id="collab-connection" title={gt`Connected Server`}>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <span
              aria-hidden
              className={`size-2 shrink-0 rounded-full ${
                sessionFailed ? "bg-warning" : "bg-success"
              }`}
            />
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-semibold text-foreground">
                  {serverHostLabel || activeServerUrl}
                </span>
                <Badge size="sm" variant={sessionFailed ? "warning" : "success"}>
                  {sessionFailed ? <T>Session mismatch</T> : <T>Connected</T>}
                </Badge>
                {isLocalHost ? (
                  <Badge size="sm" variant="secondary">
                    <T>Hosted on this machine</T>
                  </Badge>
                ) : null}
              </div>
              {activeServerUrl ? (
                <div className="truncate font-mono text-2xs text-muted-foreground">
                  {activeServerUrl}
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {activeServerUrl ? (
              <Button size="xs" variant="outline" onClick={handleCopyServerUrl}>
                {copiedUrl ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                {copiedUrl ? <T>Copied</T> : <T>Copy URL</T>}
              </Button>
            ) : null}
            {isLocalHost ? (
              <Button size="xs" variant="outline" disabled={hostStopBusy} onClick={onStopLocalHost}>
                <SquareIcon className="size-3.5" />
                <T>Stop Server</T>
              </Button>
            ) : null}
            <Button size="xs" variant="destructive-outline" onClick={onRequestDisconnect}>
              <LogOutIcon className="size-3.5" />
              <T>Disconnect</T>
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Identity</T>
              </span>
              <span className="text-xs font-semibold text-foreground">{status.displayName}</span>
              <Badge size="sm" variant="secondary">
                {roleLabel}
              </Badge>
            </div>
            {status.keyId ? (
              <div className="truncate font-mono text-2xs text-muted-foreground">
                {status.keyId}
              </div>
            ) : null}
          </div>

          <Button size="xs" variant="outline" onClick={onOpenBackupModal}>
            <ShieldCheckIcon className="size-3.5" />
            <T>Backup Key</T>
          </Button>
        </div>
      </SettingsSection>

      {sessionFailed ? (
        <Alert variant="warning" size="compact">
          <AlertTriangleIcon />
          <AlertDescription>
            <T>
              Session mismatch with the connected server. Reset the session and reconnect to refresh
              credentials.
            </T>
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={onResetSession}>
              <T>Reset Session</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      {hasSeparateLocalHostRunning && hostStatus ? (
        <Alert variant="info" size="compact">
          <InfoIcon />
          <AlertDescription>
            <T>A local Collab server is also running in the background on this machine.</T>
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" disabled={hostStopBusy} onClick={onStopLocalHost}>
              <SquareIcon className="size-3.5" />
              <T>Stop Local Server</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      <SettingsSection
        id="collab-team"
        title={gt`Team & Invites`}
        titleAction={
          members.length > 0 ? (
            <Badge size="sm" variant="secondary">
              {members.length}
            </Badge>
          ) : null
        }
      >
        {status.role === "admin" ? (
          <AdminInvitesSection environmentId={environmentId} onInviteCreated={onRefreshHost} />
        ) : null}

        <div className="divide-y divide-border/50">
          {membersLoading ? (
            <div className="px-4 py-3 text-xs text-muted-foreground">
              <T>Loading members...</T>
            </div>
          ) : members.length === 0 ? (
            <div className="px-4 py-3 text-xs text-muted-foreground">
              <T>No members loaded.</T>
            </div>
          ) : (
            members.map((member) => {
              const isCurrentUser = member.userId === status.userId;
              return (
                <div
                  key={member.userId}
                  className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{member.displayName}</span>
                    {isCurrentUser ? (
                      <span className="text-2xs text-muted-foreground">
                        <T>You</T>
                      </span>
                    ) : null}
                    <Badge size="sm" variant={member.role === "admin" ? "secondary" : "outline"}>
                      {member.role === "admin" ? gt`Admin` : gt`Member`}
                    </Badge>
                    <code className="truncate font-mono text-2xs text-muted-foreground">
                      {member.keyId}
                    </code>
                  </div>
                  {status.role === "admin" && member.role !== "admin" ? (
                    <Button
                      size="icon-xs"
                      variant="ghost-destructive"
                      aria-label={gt`Revoke member`}
                      onClick={() =>
                        void runRevokeMember({
                          environmentId,
                          input: { userId: member.userId },
                        })
                      }
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </SettingsSection>

      {isLocalHost ? (
        <SettingsSection id="collab-local-host" title={gt`Local Server Settings`}>
          <Collapsible open={localConfigOpen} onOpenChange={setLocalConfigOpen}>
            <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-xs font-medium text-foreground hover:bg-accent/40">
              <span className="flex items-center gap-2">
                <ServerIcon className="size-3.5 text-muted-foreground" />
                <T>Network, port, auto-start, and logs</T>
              </span>
              <ChevronDownIcon
                className={`size-4 text-muted-foreground transition-transform duration-150 ${
                  localConfigOpen ? "rotate-180" : ""
                }`}
              />
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="border-t border-border/50">
                <CollabHostConfigForm
                  environmentId={environmentId}
                  hostStatus={hostStatus}
                  connected={true}
                  onRefreshHost={onRefreshHost}
                />
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </SettingsSection>
      ) : null}
    </div>
  );
}

function CollabDisconnectedView(props: {
  readonly environmentId: EnvironmentId;
  readonly hostStatus: CollabHostStatus | null;
  readonly hostStopBusy: boolean;
  readonly onRefreshHost: () => void;
  readonly onStopLocalHost: () => void;
}) {
  const gt = useGT();
  const { environmentId, hostStatus, hostStopBusy, onRefreshHost, onStopLocalHost } = props;

  const runConnect = (args: Parameters<typeof collabEnvironment.connect.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.connect, args);
  const runRestoreBackupKey = (
    args: Parameters<typeof collabEnvironment.restoreBackupKey.run>[1],
  ) => runAtomCommand(appAtomRegistry, collabEnvironment.restoreBackupKey, args);

  const [tab, setTab] = useState<DisconnectedTab>(() => (hostStatus?.running ? "host" : "join"));
  const [mode, setMode] = useState<JoinMode>("invite");
  const [serverUrl, setServerUrl] = useState("http://127.0.0.1:4773");
  const [displayName, setDisplayName] = useState("");
  const [token, setToken] = useState("");
  const [backupKeyInput, setBackupKeyInput] = useState("");
  const [restoreServerOverride, setRestoreServerOverride] = useState("");
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedWizard, setCopiedWizard] = useState(false);

  const backupFileInputRef = useRef<HTMLInputElement>(null);
  const serverUrlInputRef = useRef<HTMLInputElement>(null);
  const displayNameInputRef = useRef<HTMLInputElement>(null);
  const tokenInputRef = useRef<HTMLInputElement>(null);
  const backupKeyTextareaRef = useRef<HTMLTextAreaElement>(null);

  const handleTokenChange = (raw: string) => {
    setConnectError(null);
    if (mode === "invite") {
      const parsed = parseCollabInviteUri(raw);
      if (parsed) {
        if (parsed.serverUrl) setServerUrl(parsed.serverUrl);
        if (parsed.token) {
          setToken(parsed.token);
          return;
        }
      }
    }
    setToken(raw);
  };

  const handleConnect = async (event: React.FormEvent) => {
    event.preventDefault();
    setConnectError(null);

    if (mode === "restore") {
      if (!backupKeyInput.trim()) {
        setConnectError(gt`Paste a backup key or load a key file to restore your identity.`);
        backupKeyTextareaRef.current?.focus();
        return;
      }
      setConnectBusy(true);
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
      }
      return;
    }

    if (!serverUrl.trim()) {
      setConnectError(gt`Enter the Collab server URL.`);
      serverUrlInputRef.current?.focus();
      return;
    }
    if (!displayName.trim()) {
      setConnectError(gt`Enter your display name.`);
      displayNameInputRef.current?.focus();
      return;
    }
    if (!token.trim()) {
      setConnectError(
        mode === "bootstrap"
          ? gt`Paste the first-boot bootstrap token.`
          : gt`Paste the invite link or token.`,
      );
      tokenInputRef.current?.focus();
      return;
    }

    setConnectBusy(true);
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
    }
  };

  return (
    <div className="space-y-6">
      {hostStatus?.running ? (
        <Alert variant="info" size="compact">
          <ServerIcon />
          <AlertTitle>
            <T>Local Collab server is running</T>
          </AlertTitle>
          <AlertDescription>
            <span className="truncate font-mono text-2xs">{hostStatus.publicUrl}</span>
          </AlertDescription>
          <AlertAction>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void navigator.clipboard.writeText(hostStatus.publicUrl);
                setCopiedUrl(true);
                setTimeout(() => setCopiedUrl(false), 1600);
              }}
            >
              {copiedUrl ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              {copiedUrl ? <T>Copied</T> : <T>Copy URL</T>}
            </Button>
            <Button size="xs" variant="outline" disabled={hostStopBusy} onClick={onStopLocalHost}>
              <SquareIcon className="size-3.5" />
              <T>Stop</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      <div className="flex items-center gap-1.5 border-b border-border/60 px-3 pb-2.5 sm:px-4">
        <Button
          size="xs"
          variant={tab === "join" ? "secondary" : "ghost"}
          onClick={() => setTab("join")}
        >
          <Link2Icon className="size-3.5" />
          <T>Join Server</T>
        </Button>
        <Button
          size="xs"
          variant={tab === "host" ? "secondary" : "ghost"}
          onClick={() => setTab("host")}
        >
          <ServerIcon className="size-3.5" />
          <T>Host on This Machine</T>
        </Button>
      </div>

      {tab === "join" ? (
        <div className="space-y-6">
          <SettingsSection
            id="collab-connection"
            title={gt`Connect to a Collab Server`}
            description={gt`Join an existing team server with an invite link, initialize a new server as admin, or restore your encrypted identity.`}
          >
            <form onSubmit={(e) => void handleConnect(e)} className="space-y-4 px-4 py-4">
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant={mode === "invite" ? "secondary" : "ghost"}
                  onClick={() => {
                    setMode("invite");
                    setConnectError(null);
                  }}
                >
                  <Link2Icon className="size-3.5" />
                  <T>Invite Link</T>
                </Button>
                <Button
                  type="button"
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
                  type="button"
                  size="xs"
                  variant={mode === "restore" ? "secondary" : "ghost"}
                  onClick={() => {
                    setMode("restore");
                    setConnectError(null);
                  }}
                >
                  <KeyRoundIcon className="size-3.5" />
                  <T>Backup Key</T>
                </Button>
              </div>

              {mode === "restore" ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      <T>
                        Paste a saved Harpia Collab Backup Key or load a .harpia-collab-key file to
                        restore your identity and decryption keys.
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
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => backupFileInputRef.current?.click()}
                    >
                      <UploadIcon className="size-3.5" />
                      <T>Load Key File</T>
                    </Button>
                  </div>

                  <Textarea
                    ref={backupKeyTextareaRef}
                    rows={3}
                    value={backupKeyInput}
                    onChange={(e) => {
                      setBackupKeyInput(e.target.value);
                      setConnectError(null);
                    }}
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
                <div className="space-y-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="collab-server-url"
                        className="text-xs font-medium text-foreground"
                      >
                        <T>Server URL</T>
                      </label>
                      <Input
                        ref={serverUrlInputRef}
                        id="collab-server-url"
                        size="sm"
                        value={serverUrl}
                        onChange={(e) => {
                          setServerUrl(e.target.value);
                          setConnectError(null);
                        }}
                        placeholder={gt`https://collab.example.com`}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label
                        htmlFor="collab-display-name"
                        className="text-xs font-medium text-foreground"
                      >
                        <T>Your Name</T>
                      </label>
                      <Input
                        ref={displayNameInputRef}
                        id="collab-display-name"
                        size="sm"
                        value={displayName}
                        onChange={(e) => {
                          setDisplayName(e.target.value);
                          setConnectError(null);
                        }}
                        placeholder={gt`Your name`}
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="collab-token" className="text-xs font-medium text-foreground">
                      {mode === "bootstrap" ? <T>Bootstrap Token</T> : <T>Invite Link or Token</T>}
                    </label>
                    <Input
                      ref={tokenInputRef}
                      id="collab-token"
                      size="sm"
                      value={token}
                      onChange={(e) => handleTokenChange(e.target.value)}
                      placeholder={
                        mode === "bootstrap"
                          ? gt`Paste first-boot bootstrap token`
                          : gt`Paste harpia-collab://invite?... link`
                      }
                    />
                  </div>
                </div>
              )}

              {connectError ? (
                <Alert variant="error" size="compact">
                  <AlertTriangleIcon />
                  <AlertDescription>
                    <span className="break-all">{connectError}</span>
                  </AlertDescription>
                </Alert>
              ) : null}

              <div>
                <Button type="submit" size="sm" disabled={connectBusy}>
                  <KeyRoundIcon className="size-3.5" />
                  {mode === "restore"
                    ? gt`Restore & Connect`
                    : mode === "bootstrap"
                      ? gt`Initialize Admin`
                      : gt`Join Server`}
                </Button>
              </div>
            </form>
          </SettingsSection>

          <SettingsGroup>
            <div className="space-y-2 px-4 py-3.5 text-xs">
              <div className="font-medium text-foreground">
                <T>Self-host on another machine</T>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/25 px-3 py-2">
                <code className="truncate font-mono text-foreground">{SELF_HOST_WIZARD_CMD}</code>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    void navigator.clipboard.writeText(SELF_HOST_WIZARD_CMD);
                    setCopiedWizard(true);
                    setTimeout(() => setCopiedWizard(false), 1800);
                  }}
                >
                  {copiedWizard ? (
                    <CheckIcon className="size-3.5" />
                  ) : (
                    <CopyIcon className="size-3.5" />
                  )}
                  {copiedWizard ? <T>Copied</T> : <T>Copy</T>}
                </Button>
              </div>
              <p className="text-2xs text-muted-foreground">
                <T>
                  Configures IP, port, auto-restart, and boot persistence (systemd, launchd,
                  Docker).
                </T>
              </p>
            </div>
          </SettingsGroup>
        </div>
      ) : (
        <SettingsSection
          id="collab-local-host"
          title={gt`Host on This Machine`}
          description={gt`Run a Collab server directly on this machine and share it over your local network, Tailscale, or ngrok.`}
        >
          <CollabHostConfigForm
            environmentId={environmentId}
            hostStatus={hostStatus}
            connected={false}
            onRefreshHost={onRefreshHost}
          />
        </SettingsSection>
      )}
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

  const handleCreateInvite = async (event: React.FormEvent) => {
    event.preventDefault();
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
    <div className="space-y-3 px-4 py-3.5">
      <form
        onSubmit={(e) => void handleCreateInvite(e)}
        className="flex flex-wrap items-center gap-2"
      >
        <Input
          size="sm"
          className="max-w-xs"
          value={inviteLabel}
          onChange={(e) => setInviteLabel(e.target.value)}
          placeholder={gt`Teammate name`}
        />
        <Button type="submit" size="sm" disabled={inviteBusy}>
          <UserPlusIcon className="size-3.5" />
          <T>Generate Invite</T>
        </Button>
      </form>

      {inviteError ? (
        <Alert variant="error" size="compact">
          <AlertTriangleIcon />
          <AlertDescription>
            <span className="break-all">{inviteError}</span>
          </AlertDescription>
        </Alert>
      ) : null}

      {generatedUri ? (
        <Alert variant="success" size="compact">
          <CheckIcon />
          <AlertDescription>
            <code className="truncate font-mono text-xs text-foreground">{generatedUri}</code>
          </AlertDescription>
          <AlertAction>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void navigator.clipboard.writeText(generatedUri);
                setCopiedUri(true);
                setTimeout(() => setCopiedUri(false), 1800);
              }}
            >
              {copiedUri ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              {copiedUri ? <T>Copied</T> : <T>Copy</T>}
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      {invites.length > 0 ? (
        <div className="-mx-4 -mb-3.5 divide-y divide-border/50 border-t border-border/50">
          {invites.map((inv) => (
            <div
              key={inv.inviteId}
              className="flex items-center justify-between gap-2 px-4 py-2 text-xs"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-medium text-foreground">{inv.label}</span>
                <Badge size="sm" variant="outline">
                  {inv.revokedAt ? gt`Revoked` : inv.usedAt ? gt`Used` : gt`Pending`}
                </Badge>
              </div>
              {!inv.revokedAt && !inv.usedAt ? (
                <Button
                  size="icon-xs"
                  variant="ghost-destructive"
                  aria-label={gt`Revoke invite`}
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
