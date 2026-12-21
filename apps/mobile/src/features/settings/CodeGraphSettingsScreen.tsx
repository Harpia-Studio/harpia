import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@harpia/client-runtime/errors";
import { createCodeGraphEnvironmentAtoms } from "@harpia/client-runtime/state/code-graph";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@harpia/client-runtime/state/runtime";
import type {
  CodeGraphBinarySource,
  CodeGraphMaxConcurrentIndexJobs,
  CodeGraphProjectSummary,
  CodeGraphRepoIndexEntry,
  CodeGraphRepoIndexState,
  CodeGraphStatusPhase,
  CodeGraphWorktreeMode,
} from "@harpia/contracts";
import { formatBytes } from "@harpia/shared/formatBytes";
import { msg, part, plural, T, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { connectionAtomRuntime } from "../../connection/runtime";
import { cn } from "../../lib/cn";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

const codeGraphEnvironment = createCodeGraphEnvironmentAtoms(connectionAtomRuntime);

const WORKTREE_MODE_OPTIONS: ReadonlyArray<{
  readonly mode: CodeGraphWorktreeMode;
  readonly label: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    mode: "base_repo",
    label: msg("Use base repository index"),
    description: msg(
      "Zero setup delay and shared symbol DB; reports commit mismatch metadata when branches diverge.",
    ),
  },
  {
    mode: "isolated",
    label: msg("Isolate per worktree"),
    description: msg(
      "Build a separate symbol index per managed worktree for branch-exact queries.",
    ),
  },
];

const BINARY_SOURCE_LABELS: Record<CodeGraphBinarySource, string | Msg> = {
  managed: msg("Managed"),
  custom: msg("Custom path"),
  path: msg("System PATH"),
  missing: msg("Missing"),
};

const STATUS_PHASE_LABELS: Record<CodeGraphStatusPhase, string | Msg> = {
  idle: msg("Idle"),
  installing: msg("Installing binary"),
  indexing: msg("Indexing"),
  syncing: msg("Syncing"),
  error: msg("Error"),
};

const REPO_STATE_LABELS: Record<CodeGraphRepoIndexState, string | Msg> = {
  unindexed: msg("Unindexed"),
  queued: msg("Queued"),
  indexing: msg("Indexing"),
  ready: msg("Ready"),
  error: msg("Error"),
  skipped_non_git: msg("Skipped (non-Git)"),
};

function repoStateTextClass(state: CodeGraphRepoIndexState): string {
  switch (state) {
    case "ready":
      return "text-primary-text";
    case "error":
      return "text-danger-foreground";
    default:
      return "text-foreground-muted";
  }
}

export function CodeGraphSettingsScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt`CodeGraph`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <EnvironmentCodeGraphSection
              key={environment.environmentId}
              environment={environment}
              showEnvironmentHeader={selectedTargets.length > 1}
            />
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentCodeGraphSection(props: {
  readonly environment: SettingsTarget;
  readonly showEnvironmentHeader: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = props.environment.environmentId;
  const supported = props.environment.serverConfig.environment.capabilities.codeGraph === true;

  const snapshotQuery = useEnvironmentQuery(
    supported ? codeGraphEnvironment.snapshot({ environmentId, input: {} }) : null,
  );
  const statusStreamQuery = useEnvironmentQuery(
    supported ? codeGraphEnvironment.statusStream({ environmentId, input: {} }) : null,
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

  const updateConfigCmd = useAtomCommand(codeGraphEnvironment.updateConfig, {
    label: "update CodeGraph config",
    reportFailure: false,
  });
  const installBinaryCmd = useAtomCommand(codeGraphEnvironment.installBinary, {
    label: "install CodeGraph binary",
    reportFailure: false,
  });
  const indexCmd = useAtomCommand(codeGraphEnvironment.index, {
    label: "index CodeGraph project",
    reportFailure: false,
  });
  const syncCmd = useAtomCommand(codeGraphEnvironment.sync, {
    label: "sync CodeGraph project",
    reportFailure: false,
  });
  const cancelQueueCmd = useAtomCommand(codeGraphEnvironment.cancelQueue, {
    label: "cancel CodeGraph queue",
    reportFailure: false,
  });
  const removeIndexCmd = useAtomCommand(codeGraphEnvironment.removeIndex, {
    label: "clear CodeGraph index",
    reportFailure: false,
  });

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [binaryPathDraft, setBinaryPathDraft] = useState<string | null>(null);
  const [expandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(() => new Set());

  if (!supported) {
    return (
      <SettingsSection title={props.showEnvironmentHeader ? props.environment.label : undefined}>
        <View className="p-4">
          <Notice
            icon="exclamationmark.circle"
            message={gt`Update ${{ environment: props.environment.label }} to configure and run CodeGraph indexing.`}
          />
        </View>
      </SettingsSection>
    );
  }

  if (snapshotQuery.data === null && snapshotQuery.isPending) {
    return (
      <SettingsSection title={props.showEnvironmentHeader ? props.environment.label : undefined}>
        <View className="items-center justify-center py-8">
          <AppActivityIndicator />
        </View>
      </SettingsSection>
    );
  }

  if (snapshotQuery.error && snapshotQuery.data === null) {
    return (
      <SettingsSection title={props.showEnvironmentHeader ? props.environment.label : undefined}>
        <View className="gap-3 p-4">
          <Notice tone="danger" icon="exclamationmark.circle" message={snapshotQuery.error} />
          <Button
            label={gt`Retry`}
            tone="secondary"
            size="compact"
            onPress={snapshotQuery.refresh}
          />
        </View>
      </SettingsSection>
    );
  }

  const snapshot = snapshotQuery.data;
  if (!snapshot) return null;

  const liveStatus = statusStreamQuery.data ?? snapshot.status;
  const savedBinaryPath = snapshot.config.binaryPath ?? "";
  const effectiveBinaryPathDraft = binaryPathDraft ?? savedBinaryPath;
  const isQueueActive =
    liveStatus.queueLength > 0 || liveStatus.phase === "indexing" || liveStatus.phase === "syncing";

  const runAction = async <A, E>(
    actionKey: string,
    exec: () => Promise<AtomCommandResult<A, E>>,
  ) => {
    if (busyAction !== null) return false;
    setBusyAction(actionKey);
    setMutationError(null);
    const result = await exec();
    setBusyAction(null);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      setMutationError(errorDisplayMessage(squashAtomCommandFailure(result), m));
    }
    return false;
  };

  const handleToggleEnabled = (enabled: boolean) => {
    if (!canUpdateConfig) return;
    void runAction("toggle-enabled", () => updateConfigCmd({ environmentId, input: { enabled } }));
  };

  const handleSelectWorktreeMode = (worktreeMode: CodeGraphWorktreeMode) => {
    if (!canUpdateConfig || snapshot.config.worktreeMode === worktreeMode) return;
    void runAction("worktree-mode", () =>
      updateConfigCmd({ environmentId, input: { worktreeMode } }),
    );
  };

  const handleToggleConcurrency = (highConcurrency: boolean) => {
    if (!canUpdateConfig) return;
    const maxConcurrentIndexJobs: CodeGraphMaxConcurrentIndexJobs = highConcurrency ? 2 : 1;
    void runAction("concurrency", () =>
      updateConfigCmd({ environmentId, input: { maxConcurrentIndexJobs } }),
    );
  };

  const handleInstallBinary = () => {
    if (!canInstallBinary) return;
    void runAction("install-binary", () =>
      installBinaryCmd({
        environmentId,
        input: snapshot.binary.installed ? { force: true } : {},
      }),
    );
  };

  const handleSaveBinaryPath = async () => {
    const trimmed = effectiveBinaryPathDraft.trim();
    if (trimmed.length > 0 && !canSetCustomBinaryPath) return;
    if (trimmed.length === 0 && !canUpdateConfig) return;
    const ok = await runAction("save-binary-path", () =>
      updateConfigCmd({
        environmentId,
        input: { binaryPath: trimmed.length > 0 ? trimmed : null },
      }),
    );
    if (ok) setBinaryPathDraft(null);
  };

  const handleClearBinaryPath = async () => {
    if (!canUpdateConfig) return;
    const ok = await runAction("clear-binary-path", () =>
      updateConfigCmd({ environmentId, input: { binaryPath: null } }),
    );
    if (ok) setBinaryPathDraft(null);
  };

  const handleCancelQueue = (repoPath?: string) => {
    if (!canCancelQueue) return;
    void runAction("cancel-queue", () =>
      cancelQueueCmd({ environmentId, input: repoPath ? { repoPath } : {} }),
    );
  };

  const handleIndex = (projectId: string, repoPath?: string) => {
    if (!canIndex) return;
    void runAction(`index:${projectId}:${repoPath ?? "*"}`, () =>
      indexCmd({
        environmentId,
        input: repoPath ? { projectId, repoPath } : { projectId },
      }),
    );
  };

  const handleSync = (projectId: string, repoPath?: string) => {
    if (!canSync) return;
    void runAction(`sync:${projectId}:${repoPath ?? "*"}`, () =>
      syncCmd({
        environmentId,
        input: repoPath ? { projectId, repoPath } : { projectId },
      }),
    );
  };

  const confirmClearIndex = (label: string, projectId: string, repoPath?: string) => {
    if (!canRemoveIndex) return;
    Dialog.confirm({
      title: gt`Clear CodeGraph index?`,
      message: gt`Remove local CodeGraph index data for ${{ target: label }}. You can re-index at any time.`,
      confirmText: gt`Clear index`,
      destructive: true,
      onConfirm: () => {
        void runAction(`remove:${projectId}:${repoPath ?? "*"}`, () =>
          removeIndexCmd({
            environmentId,
            input: repoPath ? { projectId, repoPath } : { projectId },
          }),
        );
      },
    });
  };

  const toggleProjectExpanded = (projectId: string) => {
    setExpandedProjects((previous) => {
      const next = new Set(previous);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const platformSupported = snapshot.binary.platformSupported !== false;

  return (
    <View className="gap-5">
      {props.showEnvironmentHeader ? (
        <Text textRole="headline" className="px-1 font-harpia-semibold text-foreground">
          {props.environment.label}
        </Text>
      ) : null}

      {!platformSupported ? (
        <Notice
          icon="exclamationmark.circle"
          message={
            snapshot.binary.platformUnsupportedReason ??
            gt`CodeGraph is not supported on this environment's operating system or architecture.`
          }
        />
      ) : null}

      {!canUpdateConfig && !canIndex ? (
        <Notice
          icon={{ ios: "lock", android: "lock" }}
          message={gt`This session has read-only access to CodeGraph on ${{ environment: props.environment.label }}.`}
        />
      ) : null}

      {mutationError ? (
        <Notice
          tone="danger"
          icon="exclamationmark.circle"
          message={mutationError}
          onDismiss={() => setMutationError(null)}
        />
      ) : null}

      <SettingsSection title={gt`General`}>
        <View className="flex-row items-center justify-between gap-3 px-4 py-3">
          <View className="min-w-0 flex-1 gap-1">
            <Text textRole="body" className="text-foreground">
              <T>Enable CodeGraph</T>
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              <T>Expose structural symbol exploration to coding agents over MCP.</T>
            </Text>
          </View>
          <ThemedSwitch
            accessibilityLabel={gt`Enable CodeGraph`}
            disabled={!platformSupported || !canUpdateConfig || busyAction !== null}
            value={platformSupported && snapshot.config.enabled}
            onValueChange={handleToggleEnabled}
          />
        </View>

        {platformSupported ? (
          <View className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-3">
            <View className="min-w-0 flex-1 gap-1">
              <Text textRole="body" className="text-foreground">
                <T>Allow 2 concurrent index jobs</T>
              </Text>
              <Text textRole="footnote" className="text-foreground-muted">
                <T>Speeds up multi-repo indexing on high-RAM hosts; defaults to 1 job.</T>
              </Text>
            </View>
            <ThemedSwitch
              accessibilityLabel={gt`Allow 2 concurrent index jobs`}
              disabled={!canUpdateConfig || busyAction !== null}
              value={snapshot.config.maxConcurrentIndexJobs === 2}
              onValueChange={handleToggleConcurrency}
            />
          </View>
        ) : null}
      </SettingsSection>

      {platformSupported ? (
        <>
          <SettingsSection title={gt`Worktree resolution`}>
            {WORKTREE_MODE_OPTIONS.map((option, index) => (
              <ListChoiceRow
                key={option.mode}
                label={m(option.label)}
                description={m(option.description)}
                selected={snapshot.config.worktreeMode === option.mode}
                separated={index > 0}
                disabled={!canUpdateConfig || busyAction !== null}
                onPress={() => handleSelectWorktreeMode(option.mode)}
              />
            ))}
          </SettingsSection>

          <SettingsSection title={gt`Binary`}>
            <View className="gap-3 p-4">
              <View className="flex-row items-center justify-between gap-2">
                <Text textRole="body" className="font-harpia-medium text-foreground">
                  {snapshot.binary.installed ? gt`Installed` : gt`Not installed`}
                </Text>
                <Text textRole="footnote" className="text-foreground-muted">
                  {snapshot.binary.version
                    ? gt`${{ source: m(BINARY_SOURCE_LABELS[snapshot.binary.source]) }} · v${{ version: snapshot.binary.version }}`
                    : m(BINARY_SOURCE_LABELS[snapshot.binary.source])}
                </Text>
              </View>

              <Text textRole="footnote" selectable className="text-foreground-muted">
                {snapshot.binary.resolvedPath ?? snapshot.binary.managedPath}
              </Text>

              {snapshot.binary.error ? (
                <Notice
                  tone="danger"
                  icon="exclamationmark.circle"
                  message={snapshot.binary.error}
                />
              ) : null}

              {!snapshot.binary.installed ? (
                <View className="flex-row flex-wrap items-center gap-2">
                  <Button
                    label={gt`Install & Enable`}
                    tone="primary"
                    size="compact"
                    loading={busyAction === "install-binary"}
                    disabled={!platformSupported || !canInstallBinary || busyAction !== null}
                    onPress={handleInstallBinary}
                  />
                </View>
              ) : null}

              <View className="gap-2 border-t border-border-subtle pt-3">
                <Text textRole="footnote" className="font-harpia-medium text-foreground">
                  <T>Custom binary path</T>
                </Text>
                <TextInput
                  accessibilityLabel={gt`Custom binary path`}
                  value={effectiveBinaryPathDraft}
                  onChangeText={setBinaryPathDraft}
                  placeholder={snapshot.binary.managedPath}
                  editable={canSetCustomBinaryPath && busyAction === null}
                  autoCapitalize="none"
                  autoCorrect={false}
                  className="min-h-10 rounded-xl px-3 py-2 text-sm text-foreground"
                />
                {!canSetCustomBinaryPath ? (
                  <Text textRole="footnote" className="text-foreground-muted">
                    <T>Terminal permission is required to configure a custom binary path.</T>
                  </Text>
                ) : (
                  <View className="flex-row flex-wrap items-center gap-2">
                    <Button
                      label={gt`Save path`}
                      tone="secondary"
                      size="compact"
                      loading={busyAction === "save-binary-path"}
                      disabled={
                        busyAction !== null || effectiveBinaryPathDraft.trim() === savedBinaryPath
                      }
                      onPress={() => void handleSaveBinaryPath()}
                    />
                    {snapshot.config.binaryPath ? (
                      <Button
                        label={gt`Reset to managed`}
                        tone="text"
                        size="compact"
                        loading={busyAction === "clear-binary-path"}
                        disabled={!canUpdateConfig || busyAction !== null}
                        onPress={() => void handleClearBinaryPath()}
                      />
                    ) : null}
                  </View>
                )}
              </View>
            </View>
          </SettingsSection>

          <SettingsSection title={gt`Queue & status`}>
            <View className="gap-3 p-4">
              <View className="flex-row items-center justify-between gap-2">
                <Text textRole="body" className="font-harpia-medium text-foreground">
                  {m(STATUS_PHASE_LABELS[liveStatus.phase])}
                </Text>
                <Text textRole="footnote" className="text-foreground-muted">
                  {gt`${plural(
                    { count: liveStatus.indexedRepoCount },
                    {
                      one: part`${{ count: liveStatus.indexedRepoCount }} repo indexed`,
                      other: part`${{ count: liveStatus.indexedRepoCount }} repos indexed`,
                    },
                  )} · ${plural(
                    { count: liveStatus.queueLength },
                    {
                      one: part`${{ count: liveStatus.queueLength }} queued`,
                      other: part`${{ count: liveStatus.queueLength }} queued`,
                    },
                  )}`}
                </Text>
              </View>

              {liveStatus.activeRepoPath ? (
                <Text textRole="footnote" selectable className="text-foreground-muted">
                  {gt`Active: ${{ path: liveStatus.activeRepoPath }}`}
                </Text>
              ) : null}

              {liveStatus.lastError ? (
                <Notice
                  tone="danger"
                  icon="exclamationmark.circle"
                  message={liveStatus.lastError}
                />
              ) : null}

              <View className="flex-row flex-wrap items-center gap-2">
                <Button
                  label={gt`Cancel queue`}
                  tone="danger"
                  size="compact"
                  loading={busyAction === "cancel-queue"}
                  disabled={!canCancelQueue || !isQueueActive || busyAction !== null}
                  onPress={() => void handleCancelQueue()}
                />
                <Button
                  label={gt`Refresh`}
                  tone="secondary"
                  size="compact"
                  disabled={busyAction !== null}
                  onPress={snapshotQuery.refresh}
                />
              </View>
            </View>
          </SettingsSection>

          {snapshot.projects.length === 0 ? (
            <SettingsSection title={gt`Projects`}>
              <View className="p-4">
                <Text textRole="footnote" className="text-foreground-muted">
                  <T>No projects are registered on this environment yet.</T>
                </Text>
              </View>
            </SettingsSection>
          ) : (
            snapshot.projects.map((project) => (
              <ProjectCodeGraphSection
                key={project.projectId}
                project={project}
                enabled={snapshot.config.enabled}
                binaryInstalled={snapshot.binary.installed}
                expanded={expandedProjects.has(project.projectId)}
                busyAction={busyAction}
                canIndex={canIndex}
                canSync={canSync}
                canRemoveIndex={canRemoveIndex}
                onToggleExpand={() => toggleProjectExpanded(project.projectId)}
                onIndex={(repoPath) => handleIndex(project.projectId, repoPath)}
                onSync={(repoPath) => handleSync(project.projectId, repoPath)}
                onConfirmClear={(label, repoPath) =>
                  confirmClearIndex(label, project.projectId, repoPath)
                }
              />
            ))
          )}
        </>
      ) : null}
    </View>
  );
}

function ProjectCodeGraphSection(props: {
  readonly project: CodeGraphProjectSummary;
  readonly enabled: boolean;
  readonly binaryInstalled: boolean;
  readonly expanded: boolean;
  readonly busyAction: string | null;
  readonly canIndex: boolean;
  readonly canSync: boolean;
  readonly canRemoveIndex: boolean;
  readonly onToggleExpand: () => void;
  readonly onIndex: (repoPath?: string) => void;
  readonly onSync: (repoPath?: string) => void;
  readonly onConfirmClear: (label: string, repoPath?: string) => void;
}) {
  const gt = useGT();
  const { project } = props;
  const canRunRepoCommands = props.enabled && props.binaryInstalled && props.busyAction === null;
  const hasAnyIndexData = project.totalDbBytes > 0 || project.indexedCount > 0;
  const collapsible = project.isMultiRoot || project.repos.length > 1;
  const showRepos = !collapsible || props.expanded;

  return (
    <SettingsSection title={project.projectName}>
      <View className="gap-3 p-4">
        <View className="gap-1">
          <Text textRole="footnote" className="text-foreground-muted">
            {gt`${{ indexed: project.indexedCount }}/${{ total: project.totalGitRepoCount }} repositories indexed · ${{ size: formatBytes(project.totalDbBytes) }}`}
          </Text>
          {project.skippedNonGitCount > 0 ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`${plural(
                { count: project.skippedNonGitCount },
                {
                  one: part`${{ count: project.skippedNonGitCount }} non-Git folder skipped`,
                  other: part`${{ count: project.skippedNonGitCount }} non-Git folders skipped`,
                },
              )}`}
            </Text>
          ) : null}
        </View>

        <View className="flex-row flex-wrap items-center gap-2">
          <Button
            label={gt`Index`}
            tone="primary"
            size="compact"
            loading={props.busyAction === `index:${project.projectId}:*`}
            disabled={!props.canIndex || !canRunRepoCommands || project.totalGitRepoCount === 0}
            onPress={() => props.onIndex()}
          />
          <Button
            label={gt`Sync`}
            tone="secondary"
            size="compact"
            loading={props.busyAction === `sync:${project.projectId}:*`}
            disabled={!props.canSync || !canRunRepoCommands || project.totalGitRepoCount === 0}
            onPress={() => props.onSync()}
          />
          <Button
            label={gt`Clear index`}
            tone="danger"
            size="compact"
            loading={props.busyAction === `remove:${project.projectId}:*`}
            disabled={!props.canRemoveIndex || !hasAnyIndexData || props.busyAction !== null}
            onPress={() => props.onConfirmClear(project.projectName)}
          />
        </View>
      </View>

      {collapsible && project.repos.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: props.expanded }}
          onPress={props.onToggleExpand}
          className="flex-row items-center justify-between border-t border-border-subtle px-4 py-3 active:opacity-70"
        >
          <Text textRole="footnote" className="font-harpia-medium text-foreground">
            {props.expanded
              ? gt`Hide repositories (${{ count: project.repos.length }})`
              : gt`Show repositories (${{ count: project.repos.length }})`}
          </Text>
          <SymbolView
            name={props.expanded ? "chevron.up" : "chevron.down"}
            size={14}
            tintColorClassName="accent-icon-muted"
          />
        </Pressable>
      ) : null}

      {showRepos
        ? project.repos.map((repo) => (
            <RepoIndexRow
              key={repo.canonicalPath}
              projectId={project.projectId}
              repo={repo}
              canRunRepoCommands={canRunRepoCommands}
              busyAction={props.busyAction}
              canIndex={props.canIndex}
              canSync={props.canSync}
              canRemoveIndex={props.canRemoveIndex}
              onIndex={() => props.onIndex(repo.canonicalPath)}
              onSync={() => props.onSync(repo.canonicalPath)}
              onConfirmClear={() => props.onConfirmClear(repo.relativeLabel, repo.canonicalPath)}
            />
          ))
        : null}
    </SettingsSection>
  );
}

function RepoIndexRow(props: {
  readonly projectId: string;
  readonly repo: CodeGraphRepoIndexEntry;
  readonly canRunRepoCommands: boolean;
  readonly busyAction: string | null;
  readonly canIndex: boolean;
  readonly canSync: boolean;
  readonly canRemoveIndex: boolean;
  readonly onIndex: () => void;
  readonly onSync: () => void;
  readonly onConfirmClear: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { repo } = props;
  const isSkipped = repo.state === "skipped_non_git";

  return (
    <View className="gap-2 border-t border-border-subtle px-4 py-3">
      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1">
          <Text
            textRole="footnote"
            className="font-harpia-medium text-foreground"
            numberOfLines={1}
          >
            {repo.relativeLabel}
          </Text>
        </View>
        <Text
          textRole="caption"
          className={cn("font-harpia-medium", repoStateTextClass(repo.state))}
        >
          {m(REPO_STATE_LABELS[repo.state])}
        </Text>
      </View>

      <Text textRole="caption" className="text-foreground-muted">
        {repo.isWorktree
          ? gt`${{ size: formatBytes(repo.dbBytes) }} · Worktree`
          : formatBytes(repo.dbBytes)}
      </Text>

      {repo.lastError ? (
        <Text textRole="caption" selectable className="text-danger-foreground">
          {repo.lastError}
        </Text>
      ) : null}

      {!isSkipped ? (
        <View className="flex-row flex-wrap items-center gap-2">
          <Button
            label={gt`Index`}
            tone="secondary"
            size="compact"
            loading={props.busyAction === `index:${props.projectId}:${repo.canonicalPath}`}
            disabled={!props.canIndex || !props.canRunRepoCommands}
            onPress={props.onIndex}
          />
          <Button
            label={gt`Sync`}
            tone="secondary"
            size="compact"
            loading={props.busyAction === `sync:${props.projectId}:${repo.canonicalPath}`}
            disabled={!props.canSync || !props.canRunRepoCommands}
            onPress={props.onSync}
          />
          {repo.dbBytes > 0 || repo.state === "ready" ? (
            <Button
              label={gt`Clear`}
              tone="danger"
              size="compact"
              loading={props.busyAction === `remove:${props.projectId}:${repo.canonicalPath}`}
              disabled={!props.canRemoveIndex || props.busyAction !== null}
              onPress={props.onConfirmClear}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
