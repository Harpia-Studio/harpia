import { useAtomValue } from "@effect/atom-react";
import type {
  CodeGraphBinarySource,
  CodeGraphMaxConcurrentIndexJobs,
  CodeGraphProjectSummary,
  CodeGraphRepoIndexEntry,
  CodeGraphRepoIndexState,
  CodeGraphStatusPhase,
  CodeGraphWorktreeMode,
  EnvironmentId,
} from "@harpia/contracts";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ChevronRightIcon,
  DatabaseIcon,
  DownloadIcon,
  RefreshCwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { formatBytes } from "../../../lib/formatBytes";
import { codeGraphEnvironment } from "../../../state/codeGraph";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../../timestampFormat";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Skeleton } from "../../ui/skeleton";
import { Switch } from "../../ui/switch";
import { toastManager } from "../../ui/toast";
import { SettingsInertControl, SettingsRow, SettingsSection } from "../settingsLayout";
import { useSearchableSetting } from "../settingsSearch";

type ClearTarget = {
  readonly label: string;
  readonly repoPath?: string;
  readonly projectId?: string;
};

function PermissionGate({
  allowed,
  reason,
  children,
}: {
  readonly allowed: boolean;
  readonly reason: string;
  readonly children: ReactNode;
}) {
  if (allowed) return children;
  return <SettingsInertControl reason={reason}>{children}</SettingsInertControl>;
}

function repoStateBadgeVariant(
  state: CodeGraphRepoIndexState,
): "success" | "info" | "warning" | "error" | "secondary" | "outline" {
  switch (state) {
    case "ready":
      return "success";
    case "indexing":
      return "info";
    case "queued":
      return "secondary";
    case "error":
      return "error";
    case "skipped_non_git":
      return "warning";
    case "unindexed":
      return "outline";
  }
}

function binarySourceBadgeVariant(
  source: CodeGraphBinarySource,
): "success" | "info" | "secondary" | "warning" {
  switch (source) {
    case "managed":
      return "success";
    case "custom":
      return "info";
    case "path":
      return "secondary";
    case "missing":
      return "warning";
  }
}

function ProjectRepoRow({
  repo,
  canIndex,
  canSync,
  canRemoveIndex,
  operatePermissionReason,
  busyKey,
  onIndexRepo,
  onSyncRepo,
  onRequestClearRepo,
}: {
  readonly repo: CodeGraphRepoIndexEntry;
  readonly canIndex: boolean;
  readonly canSync: boolean;
  readonly canRemoveIndex: boolean;
  readonly operatePermissionReason: string;
  readonly busyKey: string | null;
  readonly onIndexRepo: (repoPath: string) => void;
  readonly onSyncRepo: (repoPath: string) => void;
  readonly onRequestClearRepo: (repo: CodeGraphRepoIndexEntry) => void;
}) {
  const gt = useGT();
  const isBusy = busyKey === repo.canonicalPath;
  const isSkipped = repo.state === "skipped_non_git";
  const hasIndex = repo.state === "ready" || repo.dbBytes > 0;

  const stateLabel = (state: CodeGraphRepoIndexState): string => {
    switch (state) {
      case "ready":
        return gt`Ready`;
      case "queued":
        return gt`Queued`;
      case "indexing":
        return gt`Indexing`;
      case "error":
        return gt`Error`;
      case "skipped_non_git":
        return gt`Skipped (non-Git)`;
      case "unindexed":
        return gt`Unindexed`;
    }
  };

  return (
    <div className="flex flex-col gap-2 border-t border-border/50 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate font-mono text-xs font-medium text-foreground">
            {repo.relativeLabel}
          </span>
          <Badge size="sm" variant={repoStateBadgeVariant(repo.state)}>
            {stateLabel(repo.state)}
          </Badge>
          {repo.isWorktree ? (
            <Badge size="sm" variant="outline">
              <T>Worktree</T>
            </Badge>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          {repo.dbBytes > 0 ? <span>{formatBytes(repo.dbBytes)}</span> : null}
          {repo.lastIndexedAt !== null ? (
            <span>
              <T>
                Indexed <Var>{formatDateTimeTimestamp(repo.lastIndexedAt, "locale")}</Var>
              </T>
            </span>
          ) : null}
          {repo.lastError !== null ? (
            <span className="text-destructive-foreground">{repo.lastError}</span>
          ) : null}
        </div>
      </div>
      {!isSkipped ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <PermissionGate allowed={canIndex} reason={operatePermissionReason}>
            <Button
              size="xs"
              variant="outline"
              disabled={isBusy || repo.state === "indexing" || repo.state === "queued"}
              onClick={() => onIndexRepo(repo.canonicalPath)}
            >
              {hasIndex ? <T>Reindex</T> : <T>Index</T>}
            </Button>
          </PermissionGate>
          {repo.state === "ready" ? (
            <PermissionGate allowed={canSync} reason={operatePermissionReason}>
              <Button
                size="xs"
                variant="outline"
                disabled={isBusy}
                onClick={() => onSyncRepo(repo.canonicalPath)}
              >
                <T>Sync</T>
              </Button>
            </PermissionGate>
          ) : null}
          {hasIndex ? (
            <PermissionGate allowed={canRemoveIndex} reason={operatePermissionReason}>
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={isBusy}
                onClick={() => onRequestClearRepo(repo)}
              >
                <Trash2Icon className="size-3.5" />
                <T>Clear Index</T>
              </Button>
            </PermissionGate>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ProjectInventoryRow({
  project,
  canIndex,
  canSync,
  canRemoveIndex,
  operatePermissionReason,
  busyKey,
  onIndexProject,
  onSyncProject,
  onIndexRepo,
  onSyncRepo,
  onRequestClearRepo,
  onRequestClearProject,
}: {
  readonly project: CodeGraphProjectSummary;
  readonly canIndex: boolean;
  readonly canSync: boolean;
  readonly canRemoveIndex: boolean;
  readonly operatePermissionReason: string;
  readonly busyKey: string | null;
  readonly onIndexProject: (projectId: string) => void;
  readonly onSyncProject: (projectId: string) => void;
  readonly onIndexRepo: (repoPath: string) => void;
  readonly onSyncRepo: (repoPath: string) => void;
  readonly onRequestClearRepo: (repo: CodeGraphRepoIndexEntry) => void;
  readonly onRequestClearProject: (project: CodeGraphProjectSummary) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const isProjectBusy = busyKey === project.projectId;
  const isMultiRepo = project.isMultiRoot || project.repos.length > 1;
  const singleRepo = !isMultiRepo ? (project.repos[0] ?? null) : null;
  const hasAnyIndex = project.indexedCount > 0 || project.totalDbBytes > 0;

  const singleRepoStateLabel = (state: CodeGraphRepoIndexState): string => {
    switch (state) {
      case "ready":
        return gt`Ready`;
      case "queued":
        return gt`Queued`;
      case "indexing":
        return gt`Indexing`;
      case "error":
        return gt`Error`;
      case "skipped_non_git":
        return gt`Skipped (non-Git)`;
      case "unindexed":
        return gt`Unindexed`;
    }
  };

  return (
    <SettingsRow
      title={
        <span className="flex flex-wrap items-center gap-2">
          <span>{project.projectName}</span>
          <Badge size="sm" variant={project.indexedCount > 0 ? "success" : "outline"}>
            {gt`${{ indexed: project.indexedCount }} / ${{ total: project.totalGitRepoCount }} indexed`}
          </Badge>
          {project.totalDbBytes > 0 ? (
            <Badge size="sm" variant="secondary">
              <DatabaseIcon className="size-3" />
              {formatBytes(project.totalDbBytes)}
            </Badge>
          ) : null}
          {project.skippedNonGitCount > 0 ? (
            <Badge size="sm" variant="warning">
              {gt`${plural(
                { count: project.skippedNonGitCount },
                {
                  one: part`${{ count: project.skippedNonGitCount }} non-Git skipped`,
                  other: part`${{ count: project.skippedNonGitCount }} non-Git skipped`,
                },
              )}`}
            </Badge>
          ) : null}
          {singleRepo ? (
            <Badge size="sm" variant={repoStateBadgeVariant(singleRepo.state)}>
              {singleRepoStateLabel(singleRepo.state)}
            </Badge>
          ) : null}
        </span>
      }
      description={project.workspaceRoot}
      status={
        singleRepo && (singleRepo.lastIndexedAt !== null || singleRepo.lastError !== null) ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
            {singleRepo.lastIndexedAt !== null ? (
              <span>
                <T>
                  Indexed <Var>{formatDateTimeTimestamp(singleRepo.lastIndexedAt, "locale")}</Var>
                </T>
              </span>
            ) : null}
            {singleRepo.lastError !== null ? (
              <span className="text-destructive-foreground">{singleRepo.lastError}</span>
            ) : null}
          </div>
        ) : undefined
      }
      control={
        <div className="flex flex-wrap items-center gap-1.5">
          <PermissionGate allowed={canIndex} reason={operatePermissionReason}>
            <Button
              size="xs"
              variant="outline"
              disabled={isProjectBusy || project.totalGitRepoCount === 0}
              onClick={() => onIndexProject(project.projectId)}
            >
              {isMultiRepo ? <T>Index All</T> : hasAnyIndex ? <T>Reindex</T> : <T>Index</T>}
            </Button>
          </PermissionGate>
          {project.indexedCount > 0 ? (
            <PermissionGate allowed={canSync} reason={operatePermissionReason}>
              <Button
                size="xs"
                variant="outline"
                disabled={isProjectBusy}
                onClick={() => onSyncProject(project.projectId)}
              >
                <T>Sync</T>
              </Button>
            </PermissionGate>
          ) : null}
          {hasAnyIndex ? (
            <PermissionGate allowed={canRemoveIndex} reason={operatePermissionReason}>
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={isProjectBusy}
                onClick={() =>
                  singleRepo ? onRequestClearRepo(singleRepo) : onRequestClearProject(project)
                }
              >
                <Trash2Icon className="size-3.5" />
                <T>Clear Index</T>
              </Button>
            </PermissionGate>
          ) : null}
        </div>
      }
    >
      {isMultiRepo ? (
        <div className="pt-2 pb-2">
          <Collapsible open={expanded} onOpenChange={setExpanded}>
            <CollapsibleTrigger className="flex items-center gap-1.5 rounded-md px-1 py-1 text-xs font-medium text-muted-foreground hover:text-foreground">
              <ChevronRightIcon
                className={
                  expanded
                    ? "size-3.5 rotate-90 transition-transform"
                    : "size-3.5 transition-transform"
                }
              />
              <span>
                {expanded
                  ? gt`Hide repositories (${{ count: project.repos.length }})`
                  : gt`Show repositories (${{ count: project.repos.length }})`}
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="mt-2 overflow-hidden rounded-lg border border-border/60 bg-background/60">
                {project.repos.map((repo) => (
                  <ProjectRepoRow
                    key={repo.canonicalPath}
                    repo={repo}
                    canIndex={canIndex}
                    canSync={canSync}
                    canRemoveIndex={canRemoveIndex}
                    operatePermissionReason={operatePermissionReason}
                    busyKey={busyKey}
                    onIndexRepo={onIndexRepo}
                    onSyncRepo={onSyncRepo}
                    onRequestClearRepo={onRequestClearRepo}
                  />
                ))}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        </div>
      ) : null}
    </SettingsRow>
  );
}

export function CodeGraphSettingsPanel({
  environmentId,
  supported,
}: {
  readonly environmentId: EnvironmentId;
  readonly supported: boolean | null;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();

  const snapshotQuery = useEnvironmentQuery(
    supported === true ? codeGraphEnvironment.snapshot({ environmentId, input: {} }) : null,
  );
  const statusQuery = useEnvironmentQuery(
    supported === true ? codeGraphEnvironment.statusStream({ environmentId, input: {} }) : null,
  );

  const canUpdateConfig = useAtomValue(
    codeGraphEnvironment.updateConfig.permissionAtom(environmentId),
  );
  const canSetCustomBinaryPath = useAtomValue(
    codeGraphEnvironment.updateConfig.permissionAtom(environmentId, {
      binaryPath: "/custom/codegraph",
    }),
  );
  const canInstallBinary = useAtomValue(
    codeGraphEnvironment.installBinary.permissionAtom(environmentId),
  );
  const canIndex = useAtomValue(codeGraphEnvironment.index.permissionAtom(environmentId));
  const canSync = useAtomValue(codeGraphEnvironment.sync.permissionAtom(environmentId));
  const canCancelQueue = useAtomValue(
    codeGraphEnvironment.cancelQueue.permissionAtom(environmentId),
  );
  const canRemoveIndex = useAtomValue(
    codeGraphEnvironment.removeIndex.permissionAtom(environmentId),
  );

  const updateConfig = useAtomCommand(codeGraphEnvironment.updateConfig, { reportFailure: false });
  const installBinary = useAtomCommand(codeGraphEnvironment.installBinary, {
    reportFailure: false,
  });
  const indexCommand = useAtomCommand(codeGraphEnvironment.index, { reportFailure: false });
  const syncCommand = useAtomCommand(codeGraphEnvironment.sync, { reportFailure: false });
  const cancelQueue = useAtomCommand(codeGraphEnvironment.cancelQueue, { reportFailure: false });
  const removeIndex = useAtomCommand(codeGraphEnvironment.removeIndex, { reportFailure: false });

  const [binaryPathDraft, setBinaryPathDraft] = useState<string | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [installingBinary, setInstallingBinary] = useState(false);
  const [cancellingQueue, setCancellingQueue] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [clearTarget, setClearTarget] = useState<ClearTarget | null>(null);
  const [clearingIndex, setClearingIndex] = useState(false);

  const configPermissionReason = gt`This connection lacks permission to change CodeGraph settings on this environment.`;
  const binaryPathPermissionReason = gt`Setting a custom binary path requires terminal operation permission on this environment.`;
  const operatePermissionReason = gt`This connection lacks permission to run CodeGraph indexing operations on this environment.`;

  if (supported === false) {
    return (
      <SettingsSection
        {...searchableSetting("codegraph")}
        title={gt`CodeGraph`}
        description={gt`Structural code-graph symbol indexing and exploration for coding agents.`}
      >
        <div className="p-3 sm:p-4">
          <Alert variant="warning">
            <AlertTriangleIcon />
            <AlertTitle>
              <T>Remote server update required</T>
            </AlertTitle>
            <AlertDescription>
              <T>
                This environment does not advertise CodeGraph support yet. Update the remote Harpia
                server to configure and index repositories with CodeGraph.
              </T>
            </AlertDescription>
          </Alert>
        </div>
      </SettingsSection>
    );
  }

  const snapshot = snapshotQuery.data;

  if (supported === null || (snapshotQuery.isPending && snapshot === null)) {
    return (
      <SettingsSection
        {...searchableSetting("codegraph")}
        title={gt`CodeGraph`}
        description={gt`Structural code-graph symbol indexing and exploration for coding agents.`}
      >
        <div className="space-y-3 p-3 sm:p-4">
          <Skeleton className="h-5 w-44" />
          <Skeleton className="h-4 w-72" />
          <Skeleton className="h-9 w-full" />
        </div>
      </SettingsSection>
    );
  }

  if (snapshot === null) {
    return (
      <SettingsSection
        {...searchableSetting("codegraph")}
        title={gt`CodeGraph`}
        description={gt`Structural code-graph symbol indexing and exploration for coding agents.`}
      >
        <div className="p-3 sm:p-4">
          <Alert variant="error">
            <AlertTriangleIcon />
            <AlertTitle>
              <T>Failed to load CodeGraph settings</T>
            </AlertTitle>
            <AlertDescription>
              {snapshotQuery.error ?? gt`Unable to reach the environment for CodeGraph status.`}
            </AlertDescription>
            <AlertAction>
              <Button size="xs" variant="outline" onClick={() => snapshotQuery.refresh()}>
                <T>Retry</T>
              </Button>
            </AlertAction>
          </Alert>
        </div>
      </SettingsSection>
    );
  }

  const { config, binary, projects } = snapshot;
  const liveStatus = statusQuery.data ?? snapshot.status;
  const binaryPathValue = binaryPathDraft ?? config.binaryPath ?? "";
  const isQueueActive =
    liveStatus.phase === "indexing" || liveStatus.phase === "syncing" || liveStatus.queueLength > 0;

  const phaseLabel = (phase: CodeGraphStatusPhase): string => {
    switch (phase) {
      case "idle":
        return gt`Idle`;
      case "installing":
        return gt`Installing binary`;
      case "indexing":
        return gt`Indexing`;
      case "syncing":
        return gt`Syncing`;
      case "error":
        return gt`Error`;
    }
  };

  const binarySourceLabel = (source: CodeGraphBinarySource): string => {
    switch (source) {
      case "managed":
        return gt`Managed`;
      case "custom":
        return gt`Custom path`;
      case "path":
        return gt`System PATH`;
      case "missing":
        return gt`Missing`;
    }
  };

  const handleUpdateConfig = (
    input: Parameters<typeof updateConfig>[0]["input"],
    successTitle?: string,
  ) => {
    setSavingConfig(true);
    void updateConfig({ environmentId, input }).then((result) => {
      setSavingConfig(false);
      if (result._tag === "Success") {
        if (input.binaryPath !== undefined) {
          setBinaryPathDraft(null);
        }
        if (successTitle) {
          toastManager.add({ type: "success", title: successTitle });
        }
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to update CodeGraph settings`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleInstallBinary = (force = false) => {
    setInstallingBinary(true);
    void installBinary({
      environmentId,
      input: force ? { force: true } : {},
    }).then((result) => {
      setInstallingBinary(false);
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: force ? gt`CodeGraph binary reinstalled` : gt`CodeGraph installed and enabled`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to install CodeGraph binary`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleIndexProject = (projectId: string) => {
    setBusyKey(projectId);
    void indexCommand({ environmentId, input: { projectId } }).then((result) => {
      setBusyKey(null);
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Queued repository indexing`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to queue indexing`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleSyncProject = (projectId: string) => {
    setBusyKey(projectId);
    void syncCommand({ environmentId, input: { projectId } }).then((result) => {
      setBusyKey(null);
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Queued repository sync`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to queue sync`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleIndexRepo = (repoPath: string) => {
    setBusyKey(repoPath);
    void indexCommand({ environmentId, input: { repoPath } }).then((result) => {
      setBusyKey(null);
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Queued repository indexing`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to queue indexing`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleSyncRepo = (repoPath: string) => {
    setBusyKey(repoPath);
    void syncCommand({ environmentId, input: { repoPath } }).then((result) => {
      setBusyKey(null);
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Queued repository sync`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to queue sync`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleCancelQueue = () => {
    setCancellingQueue(true);
    void cancelQueue({ environmentId, input: {} }).then((result) => {
      setCancellingQueue(false);
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: gt`Cancelled indexing queue`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to cancel queue`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const handleConfirmClearIndex = () => {
    if (clearTarget === null) return;
    setClearingIndex(true);
    const input = clearTarget.repoPath
      ? { repoPath: clearTarget.repoPath }
      : clearTarget.projectId
        ? { projectId: clearTarget.projectId }
        : {};
    void removeIndex({ environmentId, input }).then((result) => {
      setClearingIndex(false);
      if (result._tag === "Success") {
        setClearTarget(null);
        toastManager.add({
          type: "success",
          title: gt`Cleared CodeGraph index`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to clear CodeGraph index`,
          description: formatEnvironmentQueryError(result.cause),
        });
      }
    });
  };

  const trimmedBinaryPath = binaryPathValue.trim();
  const binaryPathDirty =
    binaryPathDraft !== null && (trimmedBinaryPath || null) !== (config.binaryPath ?? null);
  const platformSupported = binary.platformSupported !== false;
  const platformUnsupportedMessage =
    binary.platformUnsupportedReason ??
    gt`CodeGraph is not supported on this environment's operating system or architecture.`;

  return (
    <>
      <SettingsSection
        {...searchableSetting("codegraph")}
        title={gt`CodeGraph`}
        description={gt`Structural code-graph symbol indexing and exploration exposed to coding agents through Harpia MCP.`}
      >
        {!platformSupported ? (
          <SettingsRow
            title={
              <span className="flex flex-wrap items-center gap-2">
                <span>
                  <T>CodeGraph unavailable</T>
                </span>
                <Badge size="sm" variant="outline">
                  <T>Unsupported OS</T>
                </Badge>
              </span>
            }
            description={platformUnsupportedMessage}
            control={<Switch checked={false} disabled aria-label={gt`Enable CodeGraph`} />}
          />
        ) : binary.installed ? (
          <SettingsRow
            title={
              <span className="flex flex-wrap items-center gap-2">
                <span>
                  <T>Enable CodeGraph</T>
                </span>
                <Badge size="sm" variant={binarySourceBadgeVariant(binary.source)}>
                  {binarySourceLabel(binary.source)}
                </Badge>
                {binary.version !== null ? (
                  <Badge size="sm" variant="outline">
                    v{binary.version}
                  </Badge>
                ) : null}
              </span>
            }
            description={gt`Expose the codegraph_explore MCP tool to coding agents in this environment.`}
            control={
              <PermissionGate allowed={canUpdateConfig} reason={configPermissionReason}>
                <Switch
                  checked={config.enabled}
                  disabled={savingConfig}
                  aria-label={gt`Enable CodeGraph`}
                  onCheckedChange={(checked) => handleUpdateConfig({ enabled: Boolean(checked) })}
                />
              </PermissionGate>
            }
          />
        ) : (
          <SettingsRow
            {...searchableSetting("codegraph-binary")}
            title={
              <span className="flex flex-wrap items-center gap-2">
                <span>
                  <T>Install CodeGraph</T>
                </span>
                <Badge size="sm" variant="warning">
                  <T>Not installed</T>
                </Badge>
              </span>
            }
            description={gt`Downloads the local CodeGraph binary and enables structural code-graph exploration for coding agents.`}
            status={
              binary.error !== null ? (
                <span className="text-destructive-foreground">{binary.error}</span>
              ) : undefined
            }
            control={
              <PermissionGate allowed={canInstallBinary} reason={configPermissionReason}>
                <Button
                  size="sm"
                  variant="default"
                  disabled={installingBinary || liveStatus.phase === "installing"}
                  onClick={() => handleInstallBinary(false)}
                >
                  <DownloadIcon className="size-3.5" />
                  {installingBinary || liveStatus.phase === "installing" ? (
                    <T>Installing...</T>
                  ) : (
                    <T>Install & Enable</T>
                  )}
                </Button>
              </PermissionGate>
            }
          />
        )}
        {isQueueActive || liveStatus.lastError !== null ? (
          <div className="px-3 py-3 sm:px-4">
            <Alert
              variant={liveStatus.phase === "error" || liveStatus.lastError ? "error" : "info"}
            >
              <AlertTitle>
                <span className="flex flex-wrap items-center gap-2">
                  <span>{phaseLabel(liveStatus.phase)}</span>
                  {liveStatus.queueLength > 0 ? (
                    <Badge size="sm" variant="secondary">
                      {gt`${{ count: liveStatus.queueLength }} queued`}
                    </Badge>
                  ) : null}
                </span>
              </AlertTitle>
              <AlertDescription>
                {liveStatus.activeRepoPath !== null ? (
                  <span className="truncate font-mono text-xs">{liveStatus.activeRepoPath}</span>
                ) : null}
                {liveStatus.lastError !== null ? <span>{liveStatus.lastError}</span> : null}
              </AlertDescription>
              {isQueueActive ? (
                <AlertAction>
                  <PermissionGate allowed={canCancelQueue} reason={operatePermissionReason}>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={cancellingQueue}
                      onClick={handleCancelQueue}
                    >
                      <XIcon className="size-3.5" />
                      <T>Cancel Queue</T>
                    </Button>
                  </PermissionGate>
                </AlertAction>
              ) : null}
            </Alert>
          </div>
        ) : null}
        {platformSupported ? (
          <div className="px-3 py-2.5 sm:px-4">
            <Collapsible>
              <CollapsibleTrigger className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
                <ChevronRightIcon className="size-3.5 transition-transform in-data-panel-open:rotate-90" />
                <T>Advanced binary options</T>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="mt-3 space-y-3 border-t border-border/60 pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="text-xs font-medium text-foreground">
                        <T>Resolved binary path</T>
                      </div>
                      <div className="break-all font-mono text-xs text-muted-foreground">
                        {binary.resolvedPath ?? binary.managedPath}
                      </div>
                    </div>
                    {binary.installed ? (
                      <PermissionGate allowed={canInstallBinary} reason={configPermissionReason}>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={installingBinary || liveStatus.phase === "installing"}
                          onClick={() => handleInstallBinary(true)}
                        >
                          <DownloadIcon className="size-3.5" />
                          {installingBinary || liveStatus.phase === "installing" ? (
                            <T>Reinstalling...</T>
                          ) : (
                            <T>Reinstall</T>
                          )}
                        </Button>
                      </PermissionGate>
                    ) : null}
                  </div>
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-foreground">
                      <T>Custom binary path</T>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      <T>
                        Optional path override for offline or air-gapped hosts. Leave blank to use
                        the managed binary or system PATH.
                      </T>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <PermissionGate
                        allowed={canSetCustomBinaryPath}
                        reason={binaryPathPermissionReason}
                      >
                        <div className="flex items-center gap-2">
                          <Input
                            value={binaryPathValue}
                            placeholder={binary.managedPath}
                            aria-label={gt`Custom binary path`}
                            onChange={(event) => setBinaryPathDraft(event.currentTarget.value)}
                          />
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={savingConfig || !binaryPathDirty}
                            onClick={() =>
                              handleUpdateConfig(
                                {
                                  binaryPath:
                                    trimmedBinaryPath.length > 0 ? trimmedBinaryPath : null,
                                },
                                gt`Saved custom binary path`,
                              )
                            }
                          >
                            <T>Save</T>
                          </Button>
                        </div>
                      </PermissionGate>
                      {config.binaryPath !== null ? (
                        <PermissionGate allowed={canUpdateConfig} reason={configPermissionReason}>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={savingConfig}
                            onClick={() =>
                              handleUpdateConfig(
                                { binaryPath: null },
                                gt`Cleared custom binary path`,
                              )
                            }
                          >
                            <T>Clear</T>
                          </Button>
                        </PermissionGate>
                      ) : null}
                    </div>
                  </div>
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </div>
        ) : null}
      </SettingsSection>

      {platformSupported ? (
        <>
          <SettingsSection
            {...searchableSetting("codegraph-indexing")}
            title={gt`Indexing & Worktrees`}
            description={gt`Control worktree index resolution and memory bounds for background indexing jobs.`}
          >
            <SettingsRow
              title={gt`Worktree mode`}
              description={gt`Resolve managed worktrees against their base repository index by default, or opt in to isolated per-worktree databases.`}
              control={
                <PermissionGate allowed={canUpdateConfig} reason={configPermissionReason}>
                  <Select
                    value={config.worktreeMode}
                    disabled={savingConfig}
                    onValueChange={(value) => {
                      if (value === "base_repo" || value === "isolated") {
                        handleUpdateConfig({ worktreeMode: value as CodeGraphWorktreeMode });
                      }
                    }}
                  >
                    <SelectTrigger aria-label={gt`Worktree mode`}>
                      <SelectValue>
                        {config.worktreeMode === "isolated"
                          ? gt`Isolated worktree index`
                          : gt`Base repository index (recommended)`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="base_repo">
                        <T>Base repository index (recommended)</T>
                      </SelectItem>
                      <SelectItem value="isolated">
                        <T>Isolated worktree index</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </PermissionGate>
              }
            />
            <SettingsRow
              title={gt`Parse workers`}
              description={gt`Number of Tree-sitter parse workers per indexing job. Lower values reduce peak host RAM usage.`}
              control={
                <PermissionGate allowed={canUpdateConfig} reason={configPermissionReason}>
                  <Select
                    value={String(config.parseWorkers)}
                    disabled={savingConfig}
                    onValueChange={(value) => {
                      const parsed = Number(value);
                      if (parsed >= 1 && parsed <= 4) {
                        handleUpdateConfig({ parseWorkers: parsed });
                      }
                    }}
                  >
                    <SelectTrigger aria-label={gt`Parse workers`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="1">1</SelectItem>
                      <SelectItem value="2">2</SelectItem>
                      <SelectItem value="3">3</SelectItem>
                      <SelectItem value="4">4</SelectItem>
                    </SelectPopup>
                  </Select>
                </PermissionGate>
              }
            />
            <SettingsRow
              title={gt`Parallel symbol resolution`}
              description={gt`Allow CodeGraph to resolve cross-file references in parallel. Disabled by default to keep indexing RAM bounded.`}
              control={
                <PermissionGate allowed={canUpdateConfig} reason={configPermissionReason}>
                  <Switch
                    checked={!config.noParallelResolve}
                    disabled={savingConfig}
                    aria-label={gt`Parallel symbol resolution`}
                    onCheckedChange={(checked) =>
                      handleUpdateConfig({ noParallelResolve: !checked })
                    }
                  />
                </PermissionGate>
              }
            />
            <SettingsRow
              title={gt`Max concurrent index jobs`}
              description={gt`Serialize repository indexing by default. Raise to 2 on high-RAM hosts to speed up multi-root indexing.`}
              control={
                <PermissionGate allowed={canUpdateConfig} reason={configPermissionReason}>
                  <Select
                    value={String(config.maxConcurrentIndexJobs)}
                    disabled={savingConfig}
                    onValueChange={(value) => {
                      if (value === "1" || value === "2") {
                        handleUpdateConfig({
                          maxConcurrentIndexJobs: Number(value) as CodeGraphMaxConcurrentIndexJobs,
                        });
                      }
                    }}
                  >
                    <SelectTrigger aria-label={gt`Max concurrent index jobs`}>
                      <SelectValue>
                        {config.maxConcurrentIndexJobs === 2 ? gt`2` : gt`1 (recommended)`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="1">
                        <T>1 job (RAM-safe default)</T>
                      </SelectItem>
                      <SelectItem value="2">
                        <T>2 jobs (high-RAM hosts)</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </PermissionGate>
              }
            />
          </SettingsSection>

          <SettingsSection
            {...searchableSetting("codegraph-projects")}
            title={gt`Indexed Repositories`}
            description={gt`Per-project and nested Git repository symbol databases stored locally under .codegraph/.`}
            headerAction={
              <Button
                size="xs"
                variant="outline"
                disabled={snapshotQuery.isPending}
                onClick={() => snapshotQuery.refresh()}
              >
                <RefreshCwIcon className="size-3.5" />
                <T>Refresh</T>
              </Button>
            }
          >
            {projects.length === 0 ? (
              <SettingsRow
                title={gt`No projects found`}
                description={gt`Add a project to this environment to index its Git repositories with CodeGraph.`}
              />
            ) : (
              projects.map((project) => (
                <ProjectInventoryRow
                  key={project.projectId}
                  project={project}
                  canIndex={canIndex}
                  canSync={canSync}
                  canRemoveIndex={canRemoveIndex}
                  operatePermissionReason={operatePermissionReason}
                  busyKey={busyKey}
                  onIndexProject={handleIndexProject}
                  onSyncProject={handleSyncProject}
                  onIndexRepo={handleIndexRepo}
                  onSyncRepo={handleSyncRepo}
                  onRequestClearRepo={(repo) =>
                    setClearTarget({
                      label: repo.relativeLabel,
                      repoPath: repo.canonicalPath,
                    })
                  }
                  onRequestClearProject={(targetProject) =>
                    setClearTarget({
                      label: targetProject.projectName,
                      projectId: targetProject.projectId,
                    })
                  }
                />
              ))
            )}
          </SettingsSection>
        </>
      ) : null}

      <AlertDialog
        open={clearTarget !== null}
        onOpenChange={(open) => {
          if (!open && !clearingIndex) setClearTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Clear CodeGraph index?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This removes the local .codegraph/ SQLite database for{" "}
                <Var>{clearTarget?.label ?? ""}</Var>. Tracked Git files are not modified, and you
                can reindex at any time.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={clearingIndex} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={clearingIndex}
              onClick={handleConfirmClearIndex}
            >
              <T>Clear Index</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
