import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@harpia/contracts";
import { T, useGT } from "gt-react";
import {
  ActivityIcon,
  AlertCircleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  DownloadIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  PlugZapIcon,
  PlusIcon,
  RefreshCwIcon,
  SendIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { useProjects } from "../../../state/entities";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { wakatimeEnvironment } from "../../../state/wakatime";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Skeleton } from "../../ui/skeleton";
import { Switch } from "../../ui/switch";
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";
import { WakaTimeHeartbeatChart } from "./WakaTimeHeartbeatChart";

const WAKATIME_API_KEY_URL = "https://wakatime.com/settings/api-key";
const WAKATIME_OAUTH_URL = "https://wakatime.com/oauth";

function fileBasename(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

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
  const recordHeartbeat = useAtomCommand(wakatimeEnvironment.recordHeartbeat, {
    reportFailure: false,
  });
  const flushQueue = useAtomCommand(wakatimeEnvironment.flushQueue, { reportFailure: false });
  const refreshToday = useAtomCommand(wakatimeEnvironment.refreshToday, { reportFailure: false });

  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [apiKeyError, setApiKeyError] = useState<string | null>(null);
  const [editingApiKey, setEditingApiKey] = useState(false);

  const [oauthTokenDraft, setOauthTokenDraft] = useState("");
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [editingOAuth, setEditingOAuth] = useState(false);

  const [priorityRuleDraft, setPriorityRuleDraft] = useState("");
  const [priorityError, setPriorityError] = useState<string | null>(null);

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [apiUrlDraft, setApiUrlDraft] = useState<string | null>(null);
  const [secretRefDraft, setSecretRefDraft] = useState<string | null>(null);
  const [intervalDraft, setIntervalDraft] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [sendingTestHb, setSendingTestHb] = useState(false);
  const [flushing, setFlushing] = useState(false);

  const snapshot = snapshotQuery.data;
  const config = snapshot?.config;
  const status = snapshot?.status;
  const localConfig = snapshot?.localConfig;

  const showApiKeyEditor = !config?.hasCredential || editingApiKey;
  const showOAuthEditor = editingOAuth;

  const runHoursCheck = () => {
    setTesting(true);
    void testConnection({ environmentId, input: {} }).then((result) => {
      setTesting(false);
      if (result._tag === "Success") {
        toastManager.add({
          type: result.value.ok ? "success" : "error",
          title: result.value.ok ? gt`WakaTime hours connected` : gt`WakaTime check failed`,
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

  const handleSendTestHeartbeat = () => {
    const firstProject = projects[0];
    const entity = firstProject?.workspaceRoot ?? "/harpia/test-heartbeat";
    const projectName = firstProject?.workspaceRoot
      ? fileBasename(firstProject.workspaceRoot)
      : "harpia";
    setSendingTestHb(true);
    void recordHeartbeat({
      environmentId,
      input: {
        entity,
        project: projectName,
        category: "ai coding",
        isWrite: true,
        source: "manual",
      },
    }).then((result) => {
      setSendingTestHb(false);
      if (result._tag === "Success") {
        const err = result.value.lastError;
        toastManager.add({
          type: err ? "error" : "success",
          title: err ? gt`Heartbeat queued (error)` : gt`Test heartbeat sent`,
          description: err ?? gt`Sent heartbeat for repository "${{ projectName }}".`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to send test heartbeat`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleImportLocalConfig = () => {
    setSaving(true);
    void updateConfig({
      environmentId,
      input: { importFromLocalConfig: true, enabled: true },
    }).then((result) => {
      setSaving(false);
      if (result._tag === "Success") {
        setEditingApiKey(false);
        setApiKeyError(null);
        toastManager.add({
          type: "success",
          title: gt`Imported API key from ~/.wakatime.cfg`,
        });
        handleSendTestHeartbeat();
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to import ~/.wakatime.cfg`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleSaveApiKey = () => {
    const trimmed = apiKeyDraft.trim();
    if (trimmed.length === 0) {
      setApiKeyError(gt`Enter a WakaTime API key before saving.`);
      return;
    }
    setApiKeyError(null);
    setSaving(true);
    void updateConfig({
      environmentId,
      input: {
        credential: trimmed,
        credentialSecretRef: null,
        authMode: "api_key",
        enabled: true,
      },
    }).then((result) => {
      setSaving(false);
      if (result._tag === "Success") {
        setApiKeyDraft("");
        setEditingApiKey(false);
        toastManager.add({
          type: "success",
          title: gt`WakaTime API key saved`,
        });
        handleSendTestHeartbeat();
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to save WakaTime API key`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleSaveOAuthToken = () => {
    const trimmed = oauthTokenDraft.trim();
    if (trimmed.length === 0) {
      setOauthError(gt`Enter a Personal OAuth token before saving.`);
      return;
    }
    setOauthError(null);
    setSaving(true);
    void updateConfig({
      environmentId,
      input: {
        oauthToken: trimmed,
      },
    }).then((result) => {
      setSaving(false);
      if (result._tag === "Success") {
        setOauthTokenDraft("");
        setEditingOAuth(false);
        toastManager.add({
          type: "success",
          title: gt`Personal OAuth token saved`,
        });
        runHoursCheck();
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to save Personal OAuth token`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleSaveAdvanced = () => {
    if (!config) return;
    const parsedInterval =
      intervalDraft === null ? undefined : Math.min(300, Math.max(15, Number(intervalDraft)));
    setSaving(true);
    void updateConfig({
      environmentId,
      input: {
        ...(apiUrlDraft !== null ? { apiUrl: apiUrlDraft.trim() } : {}),
        ...(secretRefDraft !== null ? { credentialSecretRef: secretRefDraft.trim() || null } : {}),
        ...(parsedInterval !== undefined && Number.isFinite(parsedInterval)
          ? { heartbeatIntervalSeconds: Math.round(parsedInterval) }
          : {}),
      },
    }).then((result) => {
      setSaving(false);
      if (result._tag === "Success") {
        setApiUrlDraft(null);
        setSecretRefDraft(null);
        setIntervalDraft(null);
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

  const handleFlushQueue = () => {
    setFlushing(true);
    void flushQueue({ environmentId, input: {} }).then((result) => {
      setFlushing(false);
      if (result._tag === "Success") {
        toastManager.add({
          type: result.value.lastError ? "error" : "success",
          title: gt`Sent ${{ count: result.value.sentCount }} heartbeat(s)`,
          description:
            result.value.lastError ??
            gt`Remaining offline queue: ${{ count: result.value.remainingQueueCount }}`,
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

  const hasDirtyAdvanced =
    apiUrlDraft !== null || secretRefDraft !== null || intervalDraft !== null;

  const priorityProjects = config?.priorityProjects ?? [];
  const availableWorkspaceProjects = [
    ...new Set(
      projects
        .map((project) => fileBasename(project.workspaceRoot))
        .filter((name) => name.trim().length > 0),
    ),
  ].filter((name) => !priorityProjects.some((rule) => rule.toLowerCase() === name.toLowerCase()));

  const savePriorityProjects = (nextRules: ReadonlyArray<string>) => {
    setSaving(true);
    void updateConfig({
      environmentId,
      input: { priorityProjects: [...nextRules] },
    }).then((result) => {
      setSaving(false);
      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Failed to update project priority`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleAddPriorityRule = (rawRule: string) => {
    const trimmed = rawRule.trim();
    if (trimmed.length === 0) {
      setPriorityError(gt`Enter a folder name or pattern to add.`);
      return;
    }
    if (priorityProjects.some((rule) => rule.toLowerCase() === trimmed.toLowerCase())) {
      setPriorityError(gt`That rule is already in your priority list.`);
      return;
    }
    setPriorityError(null);
    setPriorityRuleDraft("");
    savePriorityProjects([...priorityProjects, trimmed]);
  };

  const handleMovePriorityRule = (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= priorityProjects.length) return;
    const next = [...priorityProjects];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(targetIndex, 0, moved);
    savePriorityProjects(next);
  };

  const handleRemovePriorityRule = (index: number) => {
    savePriorityProjects(priorityProjects.filter((_, idx) => idx !== index));
  };

  const canSendTestHeartbeat = Boolean(canEdit && config?.hasCredential && config.enabled);

  return (
    <>
      <SettingsSection
        {...searchableSetting("wakatime-tracking")}
        title={gt`WakaTime`}
        description={gt`Track coding and AI agent hours per repository with automatic offline queueing.`}
        headerAction={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              variant="outline"
              disabled={!canSendTestHeartbeat || sendingTestHb}
              onClick={handleSendTestHeartbeat}
            >
              <ActivityIcon className="size-3.5" />
              <T>Test heartbeat</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={!canEdit || testing || (!config?.hasOAuthToken && !config?.hasCredential)}
              onClick={runHoursCheck}
            >
              <PlugZapIcon className="size-3.5" />
              <T>Test hours</T>
            </Button>
            {status && status.pendingQueueCount > 0 ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!canEdit || flushing}
                onClick={handleFlushQueue}
              >
                <SendIcon className="size-3.5" />
                <T>Flush</T>
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Refresh WakaTime status`}
              disabled={
                snapshotQuery.isPending || (!config?.hasOAuthToken && !config?.hasCredential)
              }
              onClick={() => {
                void refreshToday({ environmentId, input: { force: true } });
              }}
            >
              <RefreshCwIcon className="size-3.5" />
            </Button>
          </div>
        }
      >
        {snapshotQuery.isPending && !snapshot ? (
          <div className="space-y-3 px-3 py-4 sm:px-4">
            <div className="flex items-center justify-between gap-4">
              <Skeleton className="h-5 w-36" />
              <Skeleton className="h-5 w-24" />
            </div>
            <Skeleton className="h-4 w-72" />
          </div>
        ) : null}

        {snapshotQuery.error ? (
          <SettingsRow
            title={gt`Unable to load WakaTime settings`}
            description={snapshotQuery.error}
          />
        ) : null}

        {status ? (
          <div className="space-y-3 px-3 py-3.5 sm:px-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={status.connected ? "success" : "secondary"}>
                  {status.connected
                    ? gt`Connected`
                    : config?.hasCredential
                      ? gt`Ready`
                      : gt`Not connected`}
                </Badge>
                {status.activePriorityRule ? (
                  <Badge variant="info">
                    {gt`Priority: ${{ rule: status.activePriorityRule }}`}
                  </Badge>
                ) : null}
                {status.pendingQueueCount > 0 ? (
                  <Badge variant="warning">
                    {gt`${{ count: status.pendingQueueCount }} queued`}
                  </Badge>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-4 text-xs tabular-nums">
                {status.todayText ? (
                  <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                    <ClockIcon className="size-3.5 text-muted-foreground" />
                    {status.todayText}
                  </span>
                ) : null}
                <span className="text-muted-foreground">
                  {gt`${{ count: status.sentCountSession }} sent this session`}
                </span>
              </div>
            </div>

            {status.lastError ? (
              <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground">
                <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 break-words">{status.lastError}</span>
              </div>
            ) : status.activeProjects.length > 0 ? (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
                <span className="flex flex-wrap items-center gap-1.5">
                  <span>
                    <T>Tracking</T>
                  </span>
                  {status.activeProjects.map((project) => (
                    <Badge key={project} variant="outline" size="sm">
                      <span className="font-mono">{project}</span>
                    </Badge>
                  ))}
                </span>
                {status.suppressedProjects.length > 0 ? (
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span>
                      <T>Paused by priority</T>
                    </span>
                    {status.suppressedProjects.map((project) => (
                      <Badge key={project} variant="secondary" size="sm">
                        <span className="font-mono">{project}</span>
                      </Badge>
                    ))}
                  </span>
                ) : null}
              </div>
            ) : (
              <p className="text-pretty text-xs text-muted-foreground">
                {config?.hasCredential && !config.hasOAuthToken
                  ? gt`API key ready for heartbeats. Add a Personal OAuth token below to display today's hours.`
                  : config?.hasCredential
                    ? gt`Heartbeats send automatically for active non-settled chats and AI edits.`
                    : gt`Add your WakaTime API key below to start sending heartbeats.`}
              </p>
            )}
          </div>
        ) : null}

        {localConfig?.found && localConfig.hasApiKey && !config?.hasCredential ? (
          <SettingsRow
            title={
              <span className="flex flex-wrap items-center gap-2">
                <span>
                  <T>Local WakaTime config detected</T>
                </span>
                {localConfig.maskedApiKey ? (
                  <Badge variant="outline" size="sm">
                    <span className="font-mono">{localConfig.maskedApiKey}</span>
                  </Badge>
                ) : null}
              </span>
            }
            description={gt`Import your API key from ~/.wakatime.cfg in one click.`}
            control={
              <Button size="xs" disabled={!canEdit || saving} onClick={handleImportLocalConfig}>
                <DownloadIcon className="size-3.5" />
                <T>Import & Connect</T>
              </Button>
            }
          />
        ) : null}

        <SettingsRow
          title={
            <span className="flex flex-wrap items-center gap-2">
              <span>
                <T>API key</T>
              </span>
              {config?.hasCredential ? (
                <Badge variant="success" size="sm">
                  <T>Saved</T>
                </Badge>
              ) : (
                <Badge variant="warning" size="sm">
                  <T>Required</T>
                </Badge>
              )}
            </span>
          }
          description={
            config?.hasCredential
              ? gt`Stored encrypted on this host. Sends coding and AI heartbeats.`
              : gt`Required to record your hours. Copy your secret API key from WakaTime settings.`
          }
          control={
            !showApiKeyEditor && config?.hasCredential ? (
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canEdit || saving}
                  onClick={() => {
                    setApiKeyError(null);
                    setEditingApiKey(true);
                  }}
                >
                  <T>Replace</T>
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={!canEdit || saving}
                  aria-label={gt`Clear API key`}
                  onClick={() => {
                    setSaving(true);
                    void updateConfig({
                      environmentId,
                      input: { credential: null, credentialSecretRef: null },
                    }).then((result) => {
                      setSaving(false);
                      if (result._tag === "Success") {
                        setEditingApiKey(false);
                        toastManager.add({ type: "success", title: gt`API key cleared` });
                      }
                    });
                  }}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              </div>
            ) : null
          }
        >
          {showApiKeyEditor ? (
            <div className="space-y-1.5 pt-2 pb-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-60 max-w-full">
                  <Input
                    type="password"
                    value={apiKeyDraft}
                    disabled={!canEdit || !config}
                    aria-invalid={apiKeyError !== null}
                    aria-describedby={apiKeyError ? "wakatime-api-key-error" : undefined}
                    onChange={(event) => {
                      setApiKeyDraft(event.target.value);
                      if (apiKeyError) setApiKeyError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        handleSaveApiKey();
                      }
                    }}
                    placeholder={config?.hasCredential ? gt`Enter new API key…` : gt`waka_...`}
                  />
                </div>
                <Button size="xs" disabled={!canEdit || saving} onClick={handleSaveApiKey}>
                  <T>Save</T>
                </Button>
                {config?.hasCredential ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setEditingApiKey(false);
                      setApiKeyDraft("");
                      setApiKeyError(null);
                    }}
                  >
                    <T>Cancel</T>
                  </Button>
                ) : null}
                <a
                  href={WAKATIME_API_KEY_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                >
                  <KeyRoundIcon className="size-3.5" />
                  <T>Get API key</T>
                  <ExternalLinkIcon className="size-3 text-muted-foreground" />
                </a>
                {localConfig?.found && localConfig.hasApiKey && config?.hasCredential ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canEdit || saving}
                    onClick={handleImportLocalConfig}
                  >
                    <DownloadIcon className="size-3.5" />
                    <T>Import ~/.wakatime.cfg</T>
                  </Button>
                ) : null}
              </div>
              {apiKeyError ? (
                <p id="wakatime-api-key-error" className="text-xs text-destructive-foreground">
                  {apiKeyError}
                </p>
              ) : null}
            </div>
          ) : null}
        </SettingsRow>

        <SettingsRow
          title={
            <span className="flex flex-wrap items-center gap-2">
              <span>
                <T>Personal OAuth token</T>
              </span>
              {config?.hasOAuthToken ? (
                <Badge variant="success" size="sm">
                  <T>Saved</T>
                </Badge>
              ) : (
                <Badge variant="secondary" size="sm">
                  <T>Optional</T>
                </Badge>
              )}
            </span>
          }
          description={
            config?.hasOAuthToken
              ? gt`Stored encrypted on this host. Reads today's hours for the sidebar.`
              : gt`Displays today's total hours in Harpia. API keys alone can only send heartbeats.`
          }
          control={
            !showOAuthEditor ? (
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canEdit || saving}
                  onClick={() => {
                    setOauthError(null);
                    setEditingOAuth(true);
                  }}
                >
                  {config?.hasOAuthToken ? <T>Replace</T> : <T>Add token</T>}
                </Button>
                {config?.hasOAuthToken ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!canEdit || saving}
                    aria-label={gt`Clear OAuth token`}
                    onClick={() => {
                      setSaving(true);
                      void updateConfig({
                        environmentId,
                        input: { oauthToken: null },
                      }).then((result) => {
                        setSaving(false);
                        if (result._tag === "Success") {
                          setEditingOAuth(false);
                          toastManager.add({ type: "success", title: gt`OAuth token cleared` });
                        }
                      });
                    }}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            ) : null
          }
        >
          {showOAuthEditor ? (
            <div className="space-y-1.5 pt-2 pb-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-60 max-w-full">
                  <Input
                    type="password"
                    value={oauthTokenDraft}
                    disabled={!canEdit || !config}
                    aria-invalid={oauthError !== null}
                    aria-describedby={oauthError ? "wakatime-oauth-error" : undefined}
                    onChange={(event) => {
                      setOauthTokenDraft(event.target.value);
                      if (oauthError) setOauthError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        handleSaveOAuthToken();
                      }
                    }}
                    placeholder={
                      config?.hasOAuthToken ? gt`Enter new OAuth token…` : gt`wakatok-...`
                    }
                  />
                </div>
                <Button size="xs" disabled={!canEdit || saving} onClick={handleSaveOAuthToken}>
                  <T>Save</T>
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setEditingOAuth(false);
                    setOauthTokenDraft("");
                    setOauthError(null);
                  }}
                >
                  <T>Cancel</T>
                </Button>
                <a
                  href={WAKATIME_OAUTH_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                >
                  <ShieldCheckIcon className="size-3.5" />
                  <T>Get OAuth token</T>
                  <ExternalLinkIcon className="size-3 text-muted-foreground" />
                </a>
              </div>
              {oauthError ? (
                <p id="wakatime-oauth-error" className="text-xs text-destructive-foreground">
                  {oauthError}
                </p>
              ) : null}
            </div>
          ) : null}
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("wakatime-recent")}
        title={gt`Heartbeat Activity`}
        description={gt`Inspect session heartbeats over time, by project, by source, or as a live delivery log.`}
      >
        <WakaTimeHeartbeatChart
          heartbeats={status?.recentHeartbeats ?? []}
          sentCountSession={status?.sentCountSession ?? 0}
          canSendTest={canSendTestHeartbeat}
          sendingTest={sendingTestHb}
          onSendTestHeartbeat={handleSendTestHeartbeat}
        />
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("wakatime-behavior")}
        title={gt`Tracking Rules`}
        description={gt`Projects always use the real repository or folder name, never a worktree slug or thread title.`}
      >
        <SettingsRow
          title={gt`Enable WakaTime tracking`}
          description={gt`Send heartbeats on this host with automatic offline queueing and 30-second retries.`}
          control={
            <Switch
              checked={config?.enabled ?? false}
              disabled={!canEdit || !config}
              onCheckedChange={(checked) => {
                void updateConfig({ environmentId, input: { enabled: checked } }).then((result) => {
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
          description={gt`Send heartbeats on file edits, commands, and agent runs, resolving sub-repos inside multi-root folders.`}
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
          title={gt`Track open non-settled chats`}
          description={gt`Keep sending heartbeats for active non-settled chats to prevent time gaps; stops automatically once settled.`}
          control={
            <Switch
              checked={config?.trackOpenChats ?? true}
              disabled={!canEdit || !config}
              onCheckedChange={(checked) => {
                void updateConfig({
                  environmentId,
                  input: { trackOpenChats: checked },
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
              aria-label={gt`Track open non-settled chats`}
            />
          }
        />

        <SettingsRow
          title={gt`Show today's hours in workspace panel`}
          description={gt`Display today's total WakaTime hours inside the right workspace panel card.`}
          control={
            <Switch
              checked={config?.showInDetailsPanel ?? true}
              disabled={!canEdit || !config}
              onCheckedChange={(checked) => {
                void updateConfig({
                  environmentId,
                  input: { showInDetailsPanel: checked },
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
              aria-label={gt`Show today's hours in workspace panel`}
            />
          }
        />
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("wakatime-priority")}
        title={gt`Project Priority`}
        description={gt`When multiple projects are open at once, only the highest-priority active tier sends heartbeats. Lower tiers resume automatically once higher-priority chats settle.`}
      >
        <SettingsRow
          title={gt`Add priority rule`}
          description={gt`Matches a parent workspace folder (e.g. bidchex-repos) or a repository pattern (e.g. bidchex-*). Top rule wins.`}
          control={
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-52 max-w-full">
                <Input
                  value={priorityRuleDraft}
                  disabled={!canEdit || !config || saving}
                  aria-invalid={priorityError !== null}
                  aria-describedby={priorityError ? "wakatime-priority-error" : undefined}
                  onChange={(event) => {
                    setPriorityRuleDraft(event.target.value);
                    if (priorityError) setPriorityError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      handleAddPriorityRule(priorityRuleDraft);
                    }
                  }}
                  placeholder={gt`bidchex-repos or bidchex-*`}
                />
              </div>
              <Button
                size="xs"
                disabled={!canEdit || !config || saving}
                onClick={() => handleAddPriorityRule(priorityRuleDraft)}
              >
                <PlusIcon className="size-3.5" />
                <T>Add</T>
              </Button>
            </div>
          }
        >
          {priorityError || availableWorkspaceProjects.length > 0 ? (
            <div className="space-y-2 pt-1.5 pb-2">
              {priorityError ? (
                <p id="wakatime-priority-error" className="text-xs text-destructive-foreground">
                  {priorityError}
                </p>
              ) : null}
              {availableWorkspaceProjects.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-2xs text-muted-foreground">
                    <T>Quick add:</T>
                  </span>
                  {availableWorkspaceProjects.map((name) => (
                    <Button
                      key={name}
                      size="xs"
                      variant="outline"
                      disabled={!canEdit || !config || saving}
                      onClick={() => handleAddPriorityRule(name)}
                    >
                      <PlusIcon className="size-3" />
                      {name}
                    </Button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </SettingsRow>

        {priorityProjects.length > 0 ? (
          priorityProjects.map((rule, index) => {
            const isActiveRule =
              status?.activePriorityRule !== null &&
              status?.activePriorityRule?.toLowerCase() === rule.toLowerCase();
            return (
              <SettingsRow
                key={rule}
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" size="sm">
                      <span className="tabular-nums">{`#${index + 1}`}</span>
                    </Badge>
                    <span className="font-mono text-xs">{rule}</span>
                    {isActiveRule ? (
                      <Badge variant="success" size="sm">
                        <T>Active lock</T>
                      </Badge>
                    ) : null}
                  </span>
                }
                description={
                  index === 0
                    ? gt`Highest priority. Suppresses lower tiers whenever active.`
                    : gt`Active only when higher-priority rules have no open chats.`
                }
                control={
                  <div className="flex items-center gap-1">
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!canEdit || saving || index === 0}
                      aria-label={gt`Move priority up`}
                      onClick={() => handleMovePriorityRule(index, -1)}
                    >
                      <ArrowUpIcon className="size-3.5" />
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!canEdit || saving || index === priorityProjects.length - 1}
                      aria-label={gt`Move priority down`}
                      onClick={() => handleMovePriorityRule(index, 1)}
                    >
                      <ArrowDownIcon className="size-3.5" />
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!canEdit || saving}
                      aria-label={gt`Remove priority rule`}
                      onClick={() => handleRemovePriorityRule(index)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </div>
                }
              />
            );
          })
        ) : (
          <SettingsRow
            title={gt`No priority rules configured`}
            description={gt`All active projects send heartbeats equally. Add your main workspace above so side projects never steal its WakaTime hours.`}
          />
        )}
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("wakatime-advanced")}
        title={gt`Advanced`}
        description={gt`Custom Wakapi endpoint, heartbeat cadence, and Harpia Vault secret reference.`}
        headerAction={
          <Button size="xs" variant="ghost" onClick={() => setShowAdvanced((open) => !open)}>
            <SlidersHorizontalIcon className="size-3.5" />
            {showAdvanced ? (
              <>
                <T>Hide</T>
                <ChevronDownIcon className="size-3.5" />
              </>
            ) : (
              <>
                <T>Configure</T>
                <ChevronRightIcon className="size-3.5" />
              </>
            )}
          </Button>
        }
      >
        {showAdvanced ? (
          <>
            <SettingsRow
              title={gt`Heartbeat interval (seconds)`}
              description={gt`Minimum gap (15 to 300 seconds, default 120s) between non-write heartbeats on the same entity.`}
              control={
                <div className="w-24">
                  <Input
                    type="number"
                    min={15}
                    max={300}
                    value={intervalDraft ?? String(config?.heartbeatIntervalSeconds ?? 120)}
                    disabled={!canEdit || !config}
                    onChange={(event) => setIntervalDraft(event.target.value)}
                  />
                </div>
              }
            />

            <SettingsRow
              title={gt`API base URL`}
              description={gt`Default WakaTime API or a self-hosted Wakapi endpoint (http:// or https://).`}
              control={
                <div className="w-72 max-w-full">
                  <Input
                    value={apiUrlDraft ?? config?.apiUrl ?? "https://api.wakatime.com/api/v1"}
                    disabled={!canEdit || !config}
                    onChange={(event) => setApiUrlDraft(event.target.value)}
                    placeholder={gt`https://api.wakatime.com/api/v1`}
                  />
                </div>
              }
            />

            <SettingsRow
              title={gt`Vault secret reference`}
              description={gt`Optional Harpia Vault reference for the API key (for example vault://WAKATIME_API_KEY).`}
              control={
                <div className="w-72 max-w-full">
                  <Input
                    value={secretRefDraft ?? config?.credentialSecretRef ?? ""}
                    disabled={!canEdit || !config}
                    onChange={(event) => setSecretRefDraft(event.target.value)}
                    placeholder={gt`vault://WAKATIME_API_KEY`}
                  />
                </div>
              }
            />

            <SettingsRow
              title={gt`Save advanced settings`}
              description={gt`Apply endpoint, interval, or Vault secret reference changes.`}
              control={
                <div className="flex items-center gap-1.5">
                  {hasDirtyAdvanced ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => {
                        setApiUrlDraft(null);
                        setSecretRefDraft(null);
                        setIntervalDraft(null);
                      }}
                    >
                      <T>Reset</T>
                    </Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canEdit || saving || !hasDirtyAdvanced}
                    onClick={handleSaveAdvanced}
                  >
                    <T>Save changes</T>
                  </Button>
                </div>
              }
            />
          </>
        ) : null}
      </SettingsSection>
    </>
  );
}
