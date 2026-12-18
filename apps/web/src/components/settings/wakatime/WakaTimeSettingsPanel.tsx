import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, WakaTimeHeartbeatSource } from "@harpia/contracts";
import { T, useGT } from "gt-react";
import {
  ActivityIcon,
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
import { Switch } from "../../ui/switch";
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";

const WAKATIME_API_KEY_URL = "https://wakatime.com/settings/api-key";
const WAKATIME_OAUTH_URL = "https://wakatime.com/oauth";

function fileBasename(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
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
  const [oauthTokenDraft, setOauthTokenDraft] = useState("");
  const [priorityRuleDraft, setPriorityRuleDraft] = useState("");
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

  const sourceLabel = (source: WakaTimeHeartbeatSource): string => {
    switch (source) {
      case "file":
        return gt`File`;
      case "agent":
        return gt`AI`;
      case "active_chat":
        return gt`Open chat`;
      case "manual":
        return gt`Manual`;
    }
  };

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
          description: err ?? gt`Sent heartbeat for repository "${projectName}".`,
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
    if (trimmed.length === 0) return;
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
    if (trimmed.length === 0) return;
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
    if (trimmed.length === 0) return;
    if (priorityProjects.some((rule) => rule.toLowerCase() === trimmed.toLowerCase())) {
      setPriorityRuleDraft("");
      return;
    }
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

  return (
    <>
      <SettingsSection
        {...searchableSetting("wakatime-tracking")}
        title={gt`WakaTime`}
        description={gt`Send repository heartbeats with your API key and display today's hours with a Personal OAuth token.`}
        headerAction={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={!canEdit || sendingTestHb || !config?.hasCredential || !config.enabled}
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
              variant="outline"
              disabled={
                snapshotQuery.isPending || (!config?.hasOAuthToken && !config?.hasCredential)
              }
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
            title={gt`Status`}
            description={
              status.lastError ??
              (status.activeProjects.length > 0
                ? status.suppressedProjects.length > 0
                  ? gt`Tracking: ${status.activeProjects.join(", ")} · Paused by priority: ${status.suppressedProjects.join(", ")}`
                  : gt`Tracking repositories: ${status.activeProjects.join(", ")}`
                : config?.hasCredential && !config.hasOAuthToken
                  ? gt`API key ready for sending heartbeats. Add a Personal OAuth token below to display today's hours.`
                  : config?.hasCredential
                    ? gt`Connected. Heartbeats send automatically for active non-settled chats and AI edits.`
                    : gt`Add your WakaTime API key below to start sending heartbeats.`)
            }
            control={
              <div className="flex flex-wrap items-center gap-1.5">
                {status.activePriorityRule ? (
                  <Badge variant="info">{gt`Priority: ${status.activePriorityRule}`}</Badge>
                ) : null}
                {status.todayText ? (
                  <Badge variant="outline">
                    <ClockIcon className="size-3" />
                    {status.todayText}
                  </Badge>
                ) : null}
                <Badge variant={status.connected ? "success" : "secondary"}>
                  {status.connected
                    ? gt`Connected`
                    : config?.hasCredential
                      ? gt`Ready`
                      : gt`Not connected`}
                </Badge>
                {status.sentCountSession > 0 ? (
                  <Badge variant="secondary">
                    {status.sentCountSession} {gt`sent`}
                  </Badge>
                ) : null}
                {status.pendingQueueCount > 0 ? (
                  <Badge variant="warning">
                    {status.pendingQueueCount} {gt`queued`}
                  </Badge>
                ) : null}
              </div>
            }
          />
        ) : null}

        {localConfig?.found && localConfig.hasApiKey ? (
          <SettingsRow
            title={
              <span className="flex flex-wrap items-center gap-2">
                <span>
                  <T>Detected local WakaTime config</T>
                </span>
                {localConfig.maskedApiKey ? (
                  <Badge variant="outline">{localConfig.maskedApiKey}</Badge>
                ) : null}
              </span>
            }
            description={gt`Import your API key directly from ~/.wakatime.cfg in one click.`}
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
                <T>Step 1: API key (send heartbeats)</T>
              </span>
              {config?.hasCredential ? <Badge variant="success">{gt`Saved`}</Badge> : null}
            </span>
          }
          description={
            config?.hasCredential
              ? gt`Stored encrypted on this host. Used to send coding and AI heartbeats.`
              : gt`Required to record your hours. Copy your secret API key from WakaTime settings.`
          }
          control={
            <div className="flex flex-wrap items-center gap-2">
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
              <Input
                type="password"
                className="w-44"
                value={apiKeyDraft}
                disabled={!canEdit || !config}
                onChange={(event) => setApiKeyDraft(event.target.value)}
                placeholder={config?.hasCredential ? gt`Replace key…` : gt`waka_...`}
              />
              <Button
                size="xs"
                disabled={!canEdit || saving || apiKeyDraft.trim().length === 0}
                onClick={handleSaveApiKey}
              >
                <T>Save</T>
              </Button>
              {config?.hasCredential ? (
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
                        toastManager.add({ type: "success", title: gt`API key cleared` });
                      }
                    });
                  }}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              ) : null}
            </div>
          }
        />

        <SettingsRow
          title={
            <span className="flex flex-wrap items-center gap-2">
              <span>
                <T>Step 2: Personal OAuth token (show today's hours)</T>
              </span>
              {config?.hasOAuthToken ? <Badge variant="success">{gt`Saved`}</Badge> : null}
            </span>
          }
          description={
            config?.hasOAuthToken
              ? gt`Stored encrypted on this host. Used to read today's hours for the sidebar.`
              : gt`API keys only record heartbeats. Grab a Personal OAuth token from wakatime.com/oauth to display today's hours.`
          }
          control={
            <div className="flex flex-wrap items-center gap-2">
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
              <Input
                type="password"
                className="w-44"
                value={oauthTokenDraft}
                disabled={!canEdit || !config}
                onChange={(event) => setOauthTokenDraft(event.target.value)}
                placeholder={config?.hasOAuthToken ? gt`Replace token…` : gt`wakatok-...`}
              />
              <Button
                size="xs"
                disabled={!canEdit || saving || oauthTokenDraft.trim().length === 0}
                onClick={handleSaveOAuthToken}
              >
                <T>Save</T>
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
                        toastManager.add({ type: "success", title: gt`OAuth token cleared` });
                      }
                    });
                  }}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              ) : null}
            </div>
          }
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
        description={gt`When multiple projects are open at once, only the highest-priority active tier sends heartbeats. Sub-repos keep their own names and lower-priority projects resume automatically once higher-priority chats are settled.`}
      >
        <SettingsRow
          title={gt`Add priority rule`}
          description={gt`Matches either a parent workspace folder (e.g. bidchex-repos) or a repository pattern (e.g. bidchex-*). Top rule wins.`}
          control={
            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="w-48"
                value={priorityRuleDraft}
                disabled={!canEdit || !config || saving}
                onChange={(event) => setPriorityRuleDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    handleAddPriorityRule(priorityRuleDraft);
                  }
                }}
                placeholder={gt`bidchex-repos or bidchex-*`}
              />
              <Button
                size="xs"
                disabled={!canEdit || !config || saving || priorityRuleDraft.trim().length === 0}
                onClick={() => handleAddPriorityRule(priorityRuleDraft)}
              >
                <PlusIcon className="size-3.5" />
                <T>Add</T>
              </Button>
            </div>
          }
        />

        {availableWorkspaceProjects.length > 0 ? (
          <SettingsRow
            title={gt`Quick-add workspace`}
            description={gt`Click any registered workspace to add it to the priority list.`}
            control={
              <div className="flex flex-wrap items-center gap-1.5">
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
            }
          />
        ) : null}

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
                    <Badge variant="outline">#{index + 1}</Badge>
                    <span className="font-mono text-xs">{rule}</span>
                    {isActiveRule ? <Badge variant="success">{gt`Active lock`}</Badge> : null}
                  </span>
                }
                description={
                  index === 0
                    ? gt`Highest priority. Suppresses all other projects whenever active.`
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
        {...searchableSetting("wakatime-recent")}
        title={gt`Recent Heartbeats`}
        description={gt`Live verification of the exact repository names and files sent to WakaTime during this session.`}
      >
        {status && status.recentHeartbeats.length > 0 ? (
          status.recentHeartbeats.slice(0, 10).map((hb) => (
            <SettingsRow
              key={`${hb.time}-${hb.entity}-${hb.source}-${hb.status}`}
              title={
                <span className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">{hb.project ?? gt`Unknown`}</Badge>
                  <span className="truncate font-mono text-xs">{fileBasename(hb.entity)}</span>
                  <Badge variant="secondary">{sourceLabel(hb.source)}</Badge>
                </span>
              }
              description={[
                formatShortTime(hb.time),
                hb.category,
                hb.branch ? hb.branch : null,
                hb.language ? hb.language : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              control={
                <Badge
                  variant={
                    hb.status === "sent" ? "success" : hb.status === "queued" ? "warning" : "error"
                  }
                >
                  {hb.status === "sent"
                    ? gt`Sent`
                    : hb.status === "queued"
                      ? gt`Queued`
                      : gt`Error`}
                </Badge>
              }
            />
          ))
        ) : (
          <SettingsRow
            title={gt`No heartbeats recorded yet`}
            description={gt`Click Test heartbeat above or start chatting to see live repository heartbeats appear here.`}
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
                <Input
                  type="number"
                  min={15}
                  max={300}
                  className="w-24"
                  value={intervalDraft ?? String(config?.heartbeatIntervalSeconds ?? 120)}
                  disabled={!canEdit || !config}
                  onChange={(event) => setIntervalDraft(event.target.value)}
                />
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
              title={gt`Vault secret reference`}
              description={gt`Optional Harpia Vault reference for the API key (for example vault://WAKATIME_API_KEY).`}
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
              title={gt`Save advanced settings`}
              description={gt`Apply endpoint, interval, or Vault secret reference changes.`}
              control={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canEdit || saving || !hasDirtyAdvanced}
                  onClick={handleSaveAdvanced}
                >
                  <T>Save changes</T>
                </Button>
              }
            />
          </>
        ) : null}
      </SettingsSection>
    </>
  );
}
