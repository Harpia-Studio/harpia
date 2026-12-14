import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, WakaTimeAuthMode, WakaTimeRelayProject } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ClockIcon, PlugZapIcon, RefreshCwIcon, SendIcon } from "lucide-react";
import { useState } from "react";

import { useProjects } from "../../../state/entities";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { wakatimeEnvironment } from "../../../state/wakatime";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";

export function WakaTimeSettingsPanel({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const projects = useProjects().filter((project) => project.environmentId === environmentId);

  const canEdit = useAtomValue(wakatimeEnvironment.updateConfig.permissionAtom(environmentId));
  const snapshotQuery = useEnvironmentQuery(
    wakatimeEnvironment.snapshot({ environmentId, input: {} }),
  );
  const updateConfig = useAtomCommand(wakatimeEnvironment.updateConfig, { reportFailure: false });
  const testConnection = useAtomCommand(wakatimeEnvironment.testConnection, {
    reportFailure: false,
  });
  const flushQueue = useAtomCommand(wakatimeEnvironment.flushQueue, { reportFailure: false });
  const refreshToday = useAtomCommand(wakatimeEnvironment.refreshToday, { reportFailure: false });

  const [apiUrlDraft, setApiUrlDraft] = useState<string | null>(null);
  const [secretRefDraft, setSecretRefDraft] = useState<string | null>(null);
  const [inlineCredentialDraft, setInlineCredentialDraft] = useState("");
  const [intervalDraft, setIntervalDraft] = useState<string | null>(null);
  const [rotationDraft, setRotationDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [flushing, setFlushing] = useState(false);

  const snapshot = snapshotQuery.data;
  const config = snapshot?.config;
  const status = snapshot?.status;

  const authModeLabel = (mode: WakaTimeAuthMode): string =>
    mode === "oauth_bearer" ? gt`OAuth Bearer token` : gt`API Key (Basic)`;

  const handleSaveFields = () => {
    if (!config) return;
    const parsedInterval =
      intervalDraft === null ? undefined : Math.min(300, Math.max(30, Number(intervalDraft)));
    const parsedRotation =
      rotationDraft === null ? undefined : Math.min(120, Math.max(5, Number(rotationDraft)));
    setSaving(true);
    void updateConfig({
      environmentId,
      input: {
        ...(apiUrlDraft !== null ? { apiUrl: apiUrlDraft.trim() } : {}),
        ...(secretRefDraft !== null ? { credentialSecretRef: secretRefDraft.trim() || null } : {}),
        ...(inlineCredentialDraft.trim().length > 0
          ? { credential: inlineCredentialDraft.trim() }
          : {}),
        ...(parsedInterval !== undefined && Number.isFinite(parsedInterval)
          ? { heartbeatIntervalSeconds: Math.round(parsedInterval) }
          : {}),
        ...(parsedRotation !== undefined && Number.isFinite(parsedRotation)
          ? { relayRotationMinutes: Math.round(parsedRotation) }
          : {}),
      },
    }).then((result) => {
      setSaving(false);
      if (result._tag === "Success") {
        setApiUrlDraft(null);
        setSecretRefDraft(null);
        setInlineCredentialDraft("");
        setIntervalDraft(null);
        setRotationDraft(null);
        toastManager.add({ type: "success", title: gt`WakaTime settings saved` });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to save WakaTime settings`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleTestConnection = () => {
    setTesting(true);
    void testConnection({ environmentId, input: {} }).then((result) => {
      setTesting(false);
      if (result._tag === "Success") {
        toastManager.add({
          type: result.value.ok ? "success" : "error",
          title: result.value.ok ? gt`WakaTime connected` : gt`WakaTime connection failed`,
          description: result.value.message,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`WakaTime connection check failed`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleFlushQueue = () => {
    setFlushing(true);
    void flushQueue({ environmentId, input: {} }).then((result) => {
      setFlushing(false);
      if (result._tag === "Success") {
        toastManager.add({
          type: result.value.lastError ? "error" : "success",
          title: gt`Sent ${result.value.sentCount} heartbeat(s)`,
          description:
            result.value.lastError ??
            gt`Remaining offline queue: ${result.value.remainingQueueCount}`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to flush WakaTime queue`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleUpsertRelayProject = (nextEntry: WakaTimeRelayProject) => {
    if (!config) return;
    const exists = config.relayProjects.some((item) => item.projectId === nextEntry.projectId);
    const nextProjects = exists
      ? config.relayProjects.map((item) =>
          item.projectId === nextEntry.projectId ? nextEntry : item,
        )
      : [...config.relayProjects, nextEntry];
    void updateConfig({
      environmentId,
      input: { relayProjects: nextProjects },
    }).then((result) => {
      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Failed to update Relay project`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const hasDirtyFields =
    apiUrlDraft !== null ||
    secretRefDraft !== null ||
    inlineCredentialDraft.trim().length > 0 ||
    intervalDraft !== null ||
    rotationDraft !== null;

  return (
    <>
      <SettingsSection
        {...searchableSetting("wakatime-tracking")}
        title={gt`Hour Tracking (WakaTime)`}
        description={gt`Automatically record coding and AI agent activity with a durable offline heartbeat queue and status bar summary.`}
        headerAction={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={!canEdit || testing || !config?.hasCredential}
              onClick={handleTestConnection}
            >
              <PlugZapIcon className="size-3.5" />
              <T>Test connection</T>
            </Button>
            {status && status.pendingQueueCount > 0 ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || flushing}
                onClick={handleFlushQueue}
              >
                <SendIcon className="size-3.5" />
                <T>Flush queue</T>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={snapshotQuery.isPending}
              onClick={() => {
                void refreshToday({ environmentId, input: { force: true } });
              }}
            >
              <RefreshCwIcon className="size-3.5" />
              <T>Refresh</T>
            </Button>
          </div>
        }
      >
        {snapshotQuery.error ? (
          <SettingsRow
            title={gt`Unable to load WakaTime settings`}
            description={snapshotQuery.error}
          />
        ) : null}

        {status ? (
          <SettingsRow
            title={gt`Tracking status`}
            description={
              status.lastError ??
              (status.todayText
                ? gt`Recorded today: ${status.todayText}`
                : gt`Offline queue holds up to 500 heartbeats automatically.`)
            }
            control={
              <div className="flex flex-wrap items-center gap-2">
                {status.todayText ? (
                  <Badge variant="outline">
                    <ClockIcon className="size-3" />
                    {status.todayText}
                  </Badge>
                ) : null}
                <Badge variant={status.connected ? "success" : "secondary"}>
                  {status.connected ? gt`Connected` : gt`Idle`}
                </Badge>
                {status.pendingQueueCount > 0 ? (
                  <Badge variant="warning">
                    {status.pendingQueueCount} {gt`queued`}
                  </Badge>
                ) : null}
              </div>
            }
          />
        ) : null}

        <SettingsRow
          title={gt`Enable WakaTime tracking`}
          description={gt`Queue and send heartbeats for workspace coding and AI agent turns on this host.`}
          control={
            <Switch
              checked={config?.enabled ?? false}
              disabled={!canEdit || !config}
              onCheckedChange={(checked) => {
                void updateConfig({
                  environmentId,
                  input: { enabled: checked },
                }).then((result) => {
                  if (result._tag !== "Success") {
                    toastManager.add({
                      type: "error",
                      title: gt`Failed to toggle WakaTime`,
                      description: formatEnvironmentQueryError(result.cause),
                    });
                  }
                });
              }}
              aria-label={gt`Enable WakaTime tracking`}
            />
          }
        />

        <SettingsRow
          title={gt`Track AI agent activity`}
          description={gt`Emit ai coding heartbeats automatically as agent runs execute and complete.`}
          control={
            <Switch
              checked={config?.trackAgentActivity ?? true}
              disabled={!canEdit || !config}
              onCheckedChange={(checked) => {
                void updateConfig({
                  environmentId,
                  input: { trackAgentActivity: checked },
                }).then((result) => {
                  if (result._tag !== "Success") {
                    toastManager.add({
                      type: "error",
                      title: gt`Failed to update WakaTime setting`,
                      description: formatEnvironmentQueryError(result.cause),
                    });
                  }
                });
              }}
              aria-label={gt`Track AI agent activity`}
            />
          }
        />

        <SettingsRow
          title={gt`Authentication mode`}
          description={gt`Use a WakaTime/Wakapi API key (Basic auth) or a personal OAuth Bearer token.`}
          control={
            <Select
              value={config?.authMode ?? "api_key"}
              disabled={!canEdit || !config}
              onValueChange={(value) => {
                if (value === "api_key" || value === "oauth_bearer") {
                  void updateConfig({ environmentId, input: { authMode: value } }).then(
                    (result) => {
                      if (result._tag !== "Success") {
                        toastManager.add({
                          type: "error",
                          title: gt`Failed to update WakaTime auth mode`,
                          description: formatEnvironmentQueryError(result.cause),
                        });
                      }
                    },
                  );
                }
              }}
            >
              <SelectTrigger size="sm">
                <SelectValue>{authModeLabel(config?.authMode ?? "api_key")}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="api_key">{authModeLabel("api_key")}</SelectItem>
                <SelectItem value="oauth_bearer">{authModeLabel("oauth_bearer")}</SelectItem>
              </SelectPopup>
            </Select>
          }
        />

        <SettingsRow
          title={gt`API base URL`}
          description={gt`Default WakaTime API or a self-hosted Wakapi endpoint (http:// or https://).`}
          control={
            <Input
              value={apiUrlDraft ?? config?.apiUrl ?? "https://api.wakatime.com/api/v1"}
              disabled={!canEdit || !config}
              onChange={(event) => setApiUrlDraft(event.target.value)}
              placeholder={gt`https://api.wakatime.com/api/v1`}
            />
          }
        />

        <SettingsRow
          title={gt`Vault secret reference (optional)`}
          description={gt`Resolve your API key or OAuth token from T3 Secrets Vault (for example vault://WAKATIME_API_KEY).`}
          control={
            <Input
              value={secretRefDraft ?? config?.credentialSecretRef ?? ""}
              disabled={!canEdit || !config}
              onChange={(event) => setSecretRefDraft(event.target.value)}
              placeholder={gt`vault://WAKATIME_API_KEY`}
            />
          }
        />

        <SettingsRow
          title={gt`API key or OAuth token`}
          description={
            config?.hasCredential
              ? gt`A credential is stored encrypted on the server. Paste a new value to replace it.`
              : gt`Stored encrypted in the server secret store if no Vault reference is configured.`
          }
          control={
            <div className="flex items-center gap-2">
              <Input
                type="password"
                value={inlineCredentialDraft}
                disabled={!canEdit || !config}
                onChange={(event) => setInlineCredentialDraft(event.target.value)}
                placeholder={config?.hasCredential ? gt`Stored on server` : gt`waka_...`}
              />
              {config?.hasCredential && !config.credentialSecretRef ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canEdit || saving}
                  onClick={() => {
                    setSaving(true);
                    void updateConfig({
                      environmentId,
                      input: { credential: null },
                    }).then((result) => {
                      setSaving(false);
                      if (result._tag === "Success") {
                        setInlineCredentialDraft("");
                        toastManager.add({
                          type: "success",
                          title: gt`WakaTime credential cleared`,
                        });
                      } else {
                        toastManager.add({
                          type: "error",
                          title: gt`Failed to clear credential`,
                          description: formatEnvironmentQueryError(result.cause),
                        });
                      }
                    });
                  }}
                >
                  <T>Clear</T>
                </Button>
              ) : null}
            </div>
          }
        />

        <SettingsRow
          title={gt`Heartbeat interval (seconds)`}
          description={gt`Deduplication window (30 to 300 seconds) between consecutive heartbeats on the same entity.`}
          control={
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={30}
                max={300}
                className="w-24"
                value={intervalDraft ?? String(config?.heartbeatIntervalSeconds ?? 120)}
                disabled={!canEdit || !config}
                onChange={(event) => setIntervalDraft(event.target.value)}
              />
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || saving || !hasDirtyFields}
                onClick={handleSaveFields}
              >
                <T>Save</T>
              </Button>
            </div>
          }
        />
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("wakatime-relay")}
        title={gt`WakaTime Relay Mode`}
        description={gt`Distribute continuous multi-root and remote session heartbeats across weighted project slots on a fixed rotation.`}
      >
        <SettingsRow
          title={gt`Enable Relay mode`}
          description={
            status?.activeRelayProject
              ? gt`Active Relay project: ${status.activeRelayProject}`
              : gt`Rotate heartbeats across selected projects based on their weights.`
          }
          control={
            <Switch
              checked={config?.relayEnabled ?? false}
              disabled={!canEdit || !config}
              onCheckedChange={(checked) => {
                void updateConfig({
                  environmentId,
                  input: { relayEnabled: checked },
                }).then((result) => {
                  if (result._tag !== "Success") {
                    toastManager.add({
                      type: "error",
                      title: gt`Failed to toggle Relay mode`,
                      description: formatEnvironmentQueryError(result.cause),
                    });
                  }
                });
              }}
              aria-label={gt`Enable Relay mode`}
            />
          }
        />

        <SettingsRow
          title={gt`Rotation interval (minutes)`}
          description={gt`Duration of each weighted Relay slot (5 to 120 minutes).`}
          control={
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={5}
                max={120}
                className="w-24"
                value={rotationDraft ?? String(config?.relayRotationMinutes ?? 30)}
                disabled={!canEdit || !config}
                onChange={(event) => setRotationDraft(event.target.value)}
              />
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || saving || !hasDirtyFields}
                onClick={handleSaveFields}
              >
                <T>Save</T>
              </Button>
            </div>
          }
        />

        {projects.length > 0 ? (
          projects.map((project) => {
            const existing = config?.relayProjects.find((item) => item.projectId === project.id);
            const enabled = existing?.enabled ?? false;
            const weight = existing?.weight ?? 1;
            return (
              <SettingsRow
                key={project.id}
                title={project.title}
                description={project.workspaceRoot}
                control={
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      min={1}
                      max={100}
                      className="w-20"
                      value={String(weight)}
                      disabled={!canEdit || !config}
                      aria-label={gt`Relay weight`}
                      onChange={(event) => {
                        const nextWeight = Math.min(
                          100,
                          Math.max(1, Math.round(Number(event.target.value) || 1)),
                        );
                        handleUpsertRelayProject({
                          projectId: project.id,
                          name: existing?.name ?? project.title,
                          weight: nextWeight,
                          enabled,
                        });
                      }}
                    />
                    <Switch
                      checked={enabled}
                      disabled={!canEdit || !config}
                      onCheckedChange={(checked) => {
                        handleUpsertRelayProject({
                          projectId: project.id,
                          name: existing?.name ?? project.title,
                          weight,
                          enabled: checked,
                        });
                      }}
                      aria-label={gt`Include project in Relay`}
                    />
                  </div>
                }
              />
            );
          })
        ) : (
          <SettingsRow
            title={gt`No projects registered`}
            description={gt`Add projects to configure Relay weights and rotation.`}
          />
        )}
      </SettingsSection>
    </>
  );
}
