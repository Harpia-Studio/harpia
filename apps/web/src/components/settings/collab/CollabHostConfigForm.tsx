import { runAtomCommand } from "@harpia/client-runtime/state/runtime";
import type { CollabHostExposure, CollabHostStatus, EnvironmentId } from "@harpia/contracts";
import { T, useGT } from "gt-react";
import { AlertTriangleIcon, PlayIcon, RefreshCwIcon, SquareIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";

import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { collabEnvironment } from "../../../state/collab";
import { Alert, AlertDescription } from "../../ui/alert";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Switch } from "../../ui/switch";

export function CollabHostConfigForm(props: {
  readonly environmentId: EnvironmentId;
  readonly hostStatus: CollabHostStatus | null;
  readonly connected: boolean;
  readonly onRefreshHost: () => void;
}) {
  const gt = useGT();
  const { environmentId, hostStatus, connected, onRefreshHost } = props;

  const runHostStart = (args: Parameters<typeof collabEnvironment.hostStart.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.hostStart, args);
  const runHostStop = (args: Parameters<typeof collabEnvironment.hostStop.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.hostStop, args);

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
  const [showLogs, setShowLogs] = useState(false);

  const isRunning = hostStatus?.running === true;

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

  return (
    <div className="divide-y divide-border/50">
      <div className="space-y-4 px-4 py-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground">
              <T>Network</T>
            </span>
            <div className="flex flex-wrap items-center gap-1">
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
                    {opt === "local" ? gt`Local` : opt === "tailscale" ? gt`Tailscale` : gt`ngrok`}
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="collab-host-bind" className="text-xs font-medium text-foreground">
              <T>Bind IP</T>
            </label>
            <Input
              id="collab-host-bind"
              size="sm"
              value={hostBind}
              onChange={(e) => setHostBind(e.target.value)}
              placeholder="0.0.0.0"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="collab-host-port" className="text-xs font-medium text-foreground">
              <T>Port</T>
            </label>
            <Input
              id="collab-host-port"
              size="sm"
              value={hostPort}
              onChange={(e) => setHostPort(e.target.value)}
              placeholder="4773"
            />
          </div>
        </div>

        {exposure === "ngrok" ? (
          <div className="space-y-1.5">
            <label htmlFor="collab-ngrok-domain" className="text-xs font-medium text-foreground">
              <T>ngrok Domain (optional)</T>
            </label>
            <Input
              id="collab-ngrok-domain"
              size="sm"
              value={ngrokDomain}
              onChange={(e) => setNgrokDomain(e.target.value)}
              placeholder={gt`collab.example.ngrok-free.app`}
            />
          </div>
        ) : null}

        {!connected ? (
          <div className="space-y-1.5">
            <label htmlFor="collab-admin-name" className="text-xs font-medium text-foreground">
              <T>Admin Name</T>
            </label>
            <Input
              id="collab-admin-name"
              size="sm"
              value={hostAdminName}
              onChange={(e) => setHostAdminName(e.target.value)}
              placeholder={gt`Your name`}
            />
          </div>
        ) : null}

        {hostError ? (
          <Alert variant="error" size="compact">
            <AlertTriangleIcon />
            <AlertDescription>
              <span className="break-all">{hostError}</span>
            </AlertDescription>
          </Alert>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <label className="flex cursor-pointer items-center gap-2.5 text-xs text-foreground">
          <Switch size="sm" checked={autoStart} onCheckedChange={setAutoStart} />
          <T>Auto-start with Harpia</T>
        </label>

        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant={showLogs ? "secondary" : "outline"}
            onClick={() => {
              setShowLogs((prev) => !prev);
              onRefreshHost();
            }}
          >
            <TerminalIcon className="size-3.5" />
            <T>Logs</T>
            {hostStatus && hostStatus.logs.length > 0 ? (
              <Badge size="sm" variant="outline">
                {hostStatus.logs.length}
              </Badge>
            ) : null}
          </Button>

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
          ) : null}

          <Button size="xs" disabled={hostBusy} onClick={() => void handleHostStart()}>
            <PlayIcon className="size-3.5" />
            {isRunning ? <T>Apply & Restart</T> : <T>Start Server</T>}
          </Button>
        </div>
      </div>

      {showLogs ? (
        <div className="space-y-2 bg-background/60 px-4 py-3">
          <div className="flex items-center justify-between">
            <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
              <T>Server Logs</T>
            </span>
            <Button size="xs" variant="ghost" onClick={onRefreshHost}>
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
  );
}
