import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@harpia/client-runtime/errors";
import { createCodeGraphEnvironmentAtoms } from "@harpia/client-runtime/state/code-graph";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@harpia/client-runtime/state/runtime";
import {
  AuthTerminalOperateScope,
  type CodeGraphBinarySource,
  type CodeGraphMaxConcurrentIndexJobs,
  type CodeGraphProjectSummary,
  type CodeGraphRepoIndexEntry,
  type CodeGraphRepoIndexState,
  type CodeGraphStatusEvent,
  type CodeGraphStatusPhase,
  type CodeGraphUpdateConfigInput,
  type CodeGraphWorktreeMode,
  type EnvironmentId,
} from "@harpia/contracts";
import { formatBytes } from "@harpia/shared/formatBytes";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, confirmAlert, prompt } from "../../ui/uikit.ts";
import { Note, SettingsPage, Switch, TextBlock } from "./controls.tsx";
import { EnvironmentPicker, type SettingsTarget, useSettingsTarget } from "./EnvironmentPicker.tsx";

const codeGraphEnvironment = createCodeGraphEnvironmentAtoms(connectionAtomRuntime);

function formatPhaseLabel(phase: CodeGraphStatusPhase, m: MessageResolver): string {
  switch (phase) {
    case "idle":
      return m(msg({ context: "codegraph status phase" })`Idle`);
    case "installing":
      return m(msg({ context: "codegraph status phase" })`Installing`);
    case "indexing":
      return m(msg({ context: "codegraph status phase" })`Indexing`);
    case "syncing":
      return m(msg({ context: "codegraph status phase" })`Syncing`);
    case "error":
      return m(msg({ context: "codegraph status phase" })`Error`);
  }
}

function formatBinarySourceLabel(source: CodeGraphBinarySource, m: MessageResolver): string {
  switch (source) {
    case "managed":
      return m(msg({ context: "codegraph binary source" })`Managed`);
    case "custom":
      return m(msg({ context: "codegraph binary source" })`Custom path`);
    case "path":
      return m(msg({ context: "codegraph binary source" })`System PATH`);
    case "missing":
      return m(msg({ context: "codegraph binary source" })`Not installed`);
  }
}

function formatRepoStateLabel(state: CodeGraphRepoIndexState, m: MessageResolver): string {
  switch (state) {
    case "unindexed":
      return m(msg({ context: "codegraph repo index state" })`Unindexed`);
    case "queued":
      return m(msg({ context: "codegraph repo index state" })`Queued`);
    case "indexing":
      return m(msg({ context: "codegraph repo index state" })`Indexing`);
    case "ready":
      return m(msg({ context: "codegraph repo index state" })`Ready`);
    case "error":
      return m(msg({ context: "codegraph repo index state" })`Error`);
    case "skipped_non_git":
      return m(msg({ context: "codegraph repo index state" })`Non-Git`);
  }
}

function resolveLatestStatus(
  snapshotStatus: CodeGraphStatusEvent,
  streamResult: AsyncResult.AsyncResult<CodeGraphStatusEvent, unknown>,
): CodeGraphStatusEvent {
  const streamed = AsyncResult.getOrElse(streamResult, () => null);
  if (streamed === null) return snapshotStatus;
  const streamedAt = Date.parse(streamed.updatedAt);
  const snapshotAt = Date.parse(snapshotStatus.updatedAt);
  if (Number.isFinite(streamedAt) && Number.isFinite(snapshotAt) && snapshotAt > streamedAt) {
    return snapshotStatus;
  }
  return streamed;
}

export function CodeGraphSettingsScreen() {
  const m = useMessages();
  const { targets, target } = useSettingsTarget();
  return (
    <SettingsPage>
      {target === null ? (
        <Note>{m(msg("Select a connected environment."))}</Note>
      ) : (
        <>
          <EnvironmentPicker targets={targets} selected={target} />
          <EnvironmentCodeGraphGate key={target.environmentId} target={target} />
        </>
      )}
    </SettingsPage>
  );
}

function EnvironmentCodeGraphGate(props: { readonly target: SettingsTarget }) {
  const m = useMessages();
  if (props.target.serverConfig.environment.capabilities.codeGraph !== true) {
    return (
      <Note>
        {m(
          msg(
            "This environment runs an older server without CodeGraph support. Update the server to enable CodeGraph.",
          ),
        )}
      </Note>
    );
  }
  return (
    <EnvironmentCodeGraphContent
      environmentId={props.target.environmentId}
      label={props.target.label}
    />
  );
}

function EnvironmentCodeGraphContent(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const { environmentId, label } = props;
  const theme = useTheme();
  const m = useMessages();

  const snapshotResult = useAtomValue(codeGraphEnvironment.snapshot({ environmentId, input: {} }));
  const statusStreamResult = useAtomValue(
    codeGraphEnvironment.statusStream({ environmentId, input: {} }),
  );
  const snapshot = AsyncResult.getOrElse(snapshotResult, () => null);

  const canUpdateConfig = useAtomValue(
    codeGraphEnvironment.updateConfig.permissionAtom(environmentId),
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
  const hasTerminalScope = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canSetCustomBinaryPath = canUpdateConfig && hasTerminalScope;

  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runAction = async (
    key: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
    fallbackMessage: string,
  ): Promise<boolean> => {
    if (pendingKey !== null) return false;
    setPendingKey(key);
    setError(null);
    const result = await command();
    setPendingKey(null);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, mNow) ?? failure.message)
          : fallbackMessage,
      );
    }
    return false;
  };

  const runConfigUpdate = (input: CodeGraphUpdateConfigInput) => {
    if (!canUpdateConfig) return;
    void runAction(
      "config",
      () =>
        runAtomCommand(
          appAtomRegistry,
          codeGraphEnvironment.updateConfig,
          { environmentId, input },
          { reportFailure: false },
        ),
      mNow(msg("Could not update CodeGraph settings.")),
    );
  };

  const handleInstallBinary = (force: boolean) => {
    if (!canInstallBinary) return;
    void runAction(
      "install",
      () =>
        runAtomCommand(
          appAtomRegistry,
          codeGraphEnvironment.installBinary,
          { environmentId, input: { force } },
          { reportFailure: false },
        ),
      mNow(msg("Could not install the CodeGraph binary.")),
    );
  };

  const handleEditBinaryPath = async () => {
    if (!canSetCustomBinaryPath || pendingKey !== null || snapshot === null) return;
    const entered = await prompt({
      title: mNow(msg("Custom CodeGraph binary path")),
      initialValue: snapshot.config.binaryPath ?? "",
      confirmText: mNow(msg("Save")),
    });
    if (entered === undefined) return;
    const trimmed = entered.trim();
    if (trimmed.length === 0) {
      runConfigUpdate({ binaryPath: null });
      return;
    }
    runConfigUpdate({ binaryPath: trimmed });
  };

  const handleCancelQueue = () => {
    if (!canCancelQueue) return;
    void runAction(
      "cancel-queue",
      () =>
        runAtomCommand(
          appAtomRegistry,
          codeGraphEnvironment.cancelQueue,
          { environmentId, input: {} },
          { reportFailure: false },
        ),
      mNow(msg("Could not cancel the indexing queue.")),
    );
  };

  if (snapshotResult._tag === "Failure") {
    return (
      <GroupedSection title={label}>
        <TextBlock
          title={m(msg("Could not load CodeGraph settings"))}
          lines={[
            m(
              msg(
                "Check that this session is connected and has permission to view CodeGraph on this environment.",
              ),
            ),
          ]}
          tone="danger"
        />
        <View layout={{ paddingLeft: 18, paddingRight: 18, paddingBottom: 14 }}>
          <Button
            compact
            label={m(msg("Retry"))}
            onPress={() =>
              appAtomRegistry.refresh(codeGraphEnvironment.snapshot({ environmentId, input: {} }))
            }
          />
        </View>
      </GroupedSection>
    );
  }

  if (snapshot === null) {
    return (
      <GroupedSection title={label}>
        <TextBlock lines={[m(msg("Loading CodeGraph settings..."))]} />
      </GroupedSection>
    );
  }

  const busy = pendingKey !== null;
  const status = resolveLatestStatus(snapshot.status, statusStreamResult);
  const queueActive =
    status.queueLength > 0 || status.phase === "indexing" || status.phase === "syncing";
  const hasAnyMutationPermission =
    canUpdateConfig || canInstallBinary || canIndex || canSync || canCancelQueue || canRemoveIndex;

  const worktreeOptions: ReadonlyArray<{
    readonly value: CodeGraphWorktreeMode;
    readonly label: string;
  }> = [
    { value: "base_repo", label: m(msg({ context: "codegraph worktree mode" })`Base repo`) },
    { value: "isolated", label: m(msg({ context: "codegraph worktree mode" })`Isolated`) },
  ];

  const concurrencyOptions: ReadonlyArray<{
    readonly value: CodeGraphMaxConcurrentIndexJobs;
    readonly label: string;
  }> = [
    { value: 1, label: "1" },
    { value: 2, label: "2" },
  ];

  const binarySubtitle = `${formatBinarySourceLabel(snapshot.binary.source, m)} · ${snapshot.binary.resolvedPath ?? snapshot.binary.managedPath}`;
  const platformSupported = snapshot.binary.platformSupported !== false;

  return (
    <View layout={{ gap: 28 }}>
      {error === null ? null : <Note tone="danger">{error}</Note>}
      {!platformSupported ? (
        <Note>
          {snapshot.binary.platformUnsupportedReason ??
            m(
              msg(
                "CodeGraph is not supported on this environment's operating system or architecture.",
              ),
            )}
        </Note>
      ) : null}
      {!hasAnyMutationPermission ? (
        <Note>
          {m(
            msg(
              "This session can view CodeGraph status but cannot change settings or run indexing.",
            ),
          )}
        </Note>
      ) : null}

      <GroupedSection title={label}>
        <GroupedRow
          icon="point.3.connected.trianglepath.dotted"
          title={m(msg("Enable CodeGraph"))}
          subtitle={m(msg("Expose structural code-graph search to agents on this environment."))}
          accessory={
            <Switch
              value={platformSupported && snapshot.config.enabled}
              disabled={!platformSupported || !canUpdateConfig || busy}
              onChange={(enabled) => runConfigUpdate({ enabled })}
            />
          }
        />
      </GroupedSection>

      {platformSupported ? (
        <>
          <GroupedSection title={m(msg("Binary"))}>
            <GroupedRow
              icon={snapshot.binary.installed ? "checkmark.circle" : "exclamationmark.triangle"}
              title={m(msg("Status"))}
              subtitle={binarySubtitle}
              detail={
                snapshot.binary.installed
                  ? (snapshot.binary.version ?? m(msg("Installed")))
                  : m(msg("Missing"))
              }
            />
            {snapshot.binary.error === null ? null : (
              <TextBlock lines={[snapshot.binary.error]} tone="danger" />
            )}
            <View
              layout={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 8,
                paddingLeft: 18,
                paddingRight: 18,
                paddingTop: 12,
                paddingBottom: 12,
              }}
            >
              {!snapshot.binary.installed ? (
                <Button
                  compact
                  tone="primary"
                  label={
                    pendingKey === "install" ? m(msg("Installing...")) : m(msg("Install & Enable"))
                  }
                  disabled={!platformSupported || !canInstallBinary || busy}
                  onPress={() => handleInstallBinary(false)}
                />
              ) : null}
              <Button
                compact
                tone="secondary"
                label={
                  snapshot.config.binaryPath !== null
                    ? m(msg("Edit binary path"))
                    : m(msg("Set binary path"))
                }
                disabled={!canSetCustomBinaryPath || busy}
                onPress={() => void handleEditBinaryPath()}
              />
              {snapshot.config.binaryPath !== null ? (
                <Button
                  compact
                  tone="text"
                  label={m(msg("Use managed binary"))}
                  disabled={!canUpdateConfig || busy}
                  onPress={() => runConfigUpdate({ binaryPath: null })}
                />
              ) : null}
            </View>
          </GroupedSection>
          {canUpdateConfig && !hasTerminalScope ? (
            <Note>
              {m(msg("Setting a custom binary path requires terminal permission on this session."))}
            </Note>
          ) : null}

          <GroupedSection title={m(msg("Indexing & Worktrees"))}>
            <View
              layout={{
                gap: 10,
                paddingLeft: 18,
                paddingRight: 18,
                paddingTop: 12,
                paddingBottom: 14,
              }}
            >
              <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
                {m(msg("Worktree mode"))}
              </Text>
              <Text fontSize={14} color={theme.muted} numberOfLines={0} lineHeight={19}>
                {m(
                  msg(
                    "Base repo shares the main repository index across worktrees. Isolated indexes each worktree separately.",
                  ),
                )}
              </Text>
              <View style={!canUpdateConfig || busy ? { opacity: 0.5 } : undefined}>
                <SegmentedControl
                  compact
                  options={worktreeOptions}
                  selected={snapshot.config.worktreeMode}
                  onSelect={(worktreeMode) => {
                    if (!canUpdateConfig || busy || worktreeMode === snapshot.config.worktreeMode)
                      return;
                    runConfigUpdate({ worktreeMode });
                  }}
                />
              </View>
            </View>

            <View
              layout={{
                gap: 10,
                paddingLeft: 18,
                paddingRight: 18,
                paddingTop: 12,
                paddingBottom: 14,
              }}
            >
              <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
                {m(msg("Concurrent index jobs"))}
              </Text>
              <Text fontSize={14} color={theme.muted} numberOfLines={0} lineHeight={19}>
                {m(msg("Keep at 1 on standard machines to avoid memory spikes during indexing."))}
              </Text>
              <View style={!canUpdateConfig || busy ? { opacity: 0.5 } : undefined}>
                <SegmentedControl
                  compact
                  options={concurrencyOptions}
                  selected={snapshot.config.maxConcurrentIndexJobs}
                  onSelect={(maxConcurrentIndexJobs) => {
                    if (
                      !canUpdateConfig ||
                      busy ||
                      maxConcurrentIndexJobs === snapshot.config.maxConcurrentIndexJobs
                    ) {
                      return;
                    }
                    runConfigUpdate({ maxConcurrentIndexJobs });
                  }}
                />
              </View>
            </View>

            <GroupedRow
              title={m(msg("Serialize symbol resolution"))}
              subtitle={m(msg("Limits parallel resolution workers to lower peak RAM usage."))}
              accessory={
                <Switch
                  value={snapshot.config.noParallelResolve}
                  disabled={!canUpdateConfig || busy}
                  onChange={(noParallelResolve) => runConfigUpdate({ noParallelResolve })}
                />
              }
            />
          </GroupedSection>

          <GroupedSection title={m(msg("Queue & Status"))}>
            <GroupedRow
              icon="waveform"
              title={m(msg("Activity"))}
              detail={formatPhaseLabel(status.phase, m)}
              {...(status.activeRepoPath === null ? {} : { subtitle: status.activeRepoPath })}
            />
            <GroupedRow
              icon="list.number"
              title={m(msg("Queued repositories"))}
              subtitle={m(msg`${{ count: status.indexedRepoCount }} indexed`)}
              detail={String(status.queueLength)}
            />
            {status.lastError === null ? null : (
              <TextBlock lines={[status.lastError]} tone="danger" />
            )}
            {queueActive ? (
              <View
                layout={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: 8,
                  paddingLeft: 18,
                  paddingRight: 18,
                  paddingTop: 12,
                  paddingBottom: 12,
                }}
              >
                <Button
                  compact
                  tone="danger"
                  label={m(msg("Cancel queue"))}
                  disabled={!canCancelQueue || busy}
                  onPress={handleCancelQueue}
                />
              </View>
            ) : null}
          </GroupedSection>

          {snapshot.projects.length === 0 ? (
            <GroupedSection title={m(msg("Projects"))}>
              <TextBlock lines={[m(msg("No projects registered on this environment."))]} />
            </GroupedSection>
          ) : (
            snapshot.projects.map((project) => (
              <ProjectCodeGraphSection
                key={project.projectId}
                environmentId={environmentId}
                project={project}
                binaryInstalled={snapshot.binary.installed}
                busy={busy}
                permissions={{
                  canIndex,
                  canSync,
                  canCancelQueue,
                  canRemoveIndex,
                }}
                runAction={runAction}
              />
            ))
          )}
        </>
      ) : null}
    </View>
  );
}

function ProjectCodeGraphSection(props: {
  readonly environmentId: EnvironmentId;
  readonly project: CodeGraphProjectSummary;
  readonly binaryInstalled: boolean;
  readonly busy: boolean;
  readonly permissions: {
    readonly canIndex: boolean;
    readonly canSync: boolean;
    readonly canCancelQueue: boolean;
    readonly canRemoveIndex: boolean;
  };
  readonly runAction: (
    key: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
    fallbackMessage: string,
  ) => Promise<boolean>;
}) {
  const { environmentId, project, binaryInstalled, busy, permissions, runAction } = props;
  const m = useMessages();
  const [expanded, setExpanded] = useState(!(project.isMultiRoot || project.repos.length > 3));

  const summaryParts = [
    m(
      msg`${{ indexed: project.indexedCount }} / ${{ total: project.totalGitRepoCount }} repositories indexed`,
    ),
    formatBytes(project.totalDbBytes),
  ];
  if (project.skippedNonGitCount > 0) {
    summaryParts.push(m(msg`${{ count: project.skippedNonGitCount }} non-Git skipped`));
  }

  const handleIndexProject = () => {
    if (!permissions.canIndex || !binaryInstalled) return;
    void runAction(
      `index:${project.projectId}`,
      () =>
        runAtomCommand(
          appAtomRegistry,
          codeGraphEnvironment.index,
          { environmentId, input: { projectId: project.projectId } },
          { reportFailure: false },
        ),
      mNow(msg("Could not start CodeGraph indexing.")),
    );
  };

  const handleSyncProject = () => {
    if (!permissions.canSync || !binaryInstalled) return;
    void runAction(
      `sync:${project.projectId}`,
      () =>
        runAtomCommand(
          appAtomRegistry,
          codeGraphEnvironment.sync,
          { environmentId, input: { projectId: project.projectId } },
          { reportFailure: false },
        ),
      mNow(msg("Could not sync CodeGraph index.")),
    );
  };

  const handleClearProject = async () => {
    if (!permissions.canRemoveIndex || busy) return;
    const confirmed = await confirmAlert({
      title: mNow(msg("Clear CodeGraph index?")),
      message: mNow(msg`Remove stored CodeGraph indexes for ${{ project: project.projectName }}?`),
      confirmTitle: mNow(msg("Clear index")),
      destructive: true,
    });
    if (!confirmed) return;
    void runAction(
      `remove:${project.projectId}`,
      () =>
        runAtomCommand(
          appAtomRegistry,
          codeGraphEnvironment.removeIndex,
          { environmentId, input: { projectId: project.projectId } },
          { reportFailure: false },
        ),
      mNow(msg("Could not clear CodeGraph index.")),
    );
  };

  const handleRepoPress = async (repo: CodeGraphRepoIndexEntry) => {
    if (busy || repo.state === "skipped_non_git") return;
    const repoLabel = repo.relativeLabel || repo.canonicalPath;
    const actions: Array<{
      readonly title: string;
      readonly run: () => void | Promise<void>;
    }> = [];

    if (permissions.canIndex && binaryInstalled) {
      actions.push({
        title: mNow(msg("Index repository")),
        run: () =>
          void runAction(
            `index-repo:${repo.canonicalPath}`,
            () =>
              runAtomCommand(
                appAtomRegistry,
                codeGraphEnvironment.index,
                {
                  environmentId,
                  input: { projectId: project.projectId, repoPath: repo.canonicalPath },
                },
                { reportFailure: false },
              ),
            mNow(msg("Could not index repository.")),
          ),
      });
    }
    if (permissions.canSync && binaryInstalled) {
      actions.push({
        title: mNow(msg("Sync repository")),
        run: () =>
          void runAction(
            `sync-repo:${repo.canonicalPath}`,
            () =>
              runAtomCommand(
                appAtomRegistry,
                codeGraphEnvironment.sync,
                {
                  environmentId,
                  input: { projectId: project.projectId, repoPath: repo.canonicalPath },
                },
                { reportFailure: false },
              ),
            mNow(msg("Could not sync repository.")),
          ),
      });
    }
    if (permissions.canCancelQueue && (repo.state === "queued" || repo.state === "indexing")) {
      actions.push({
        title: mNow(msg("Cancel queued job")),
        run: () =>
          void runAction(
            `cancel-repo:${repo.canonicalPath}`,
            () =>
              runAtomCommand(
                appAtomRegistry,
                codeGraphEnvironment.cancelQueue,
                { environmentId, input: { repoPath: repo.canonicalPath } },
                { reportFailure: false },
              ),
            mNow(msg("Could not cancel repository job.")),
          ),
      });
    }
    if (permissions.canRemoveIndex && (repo.dbBytes > 0 || repo.state === "ready")) {
      actions.push({
        title: mNow(msg("Clear repository index")),
        run: async () => {
          const confirmed = await confirmAlert({
            title: mNow(msg("Clear repository index?")),
            message: mNow(msg`Remove stored CodeGraph index for ${{ repo: repoLabel }}?`),
            confirmTitle: mNow(msg("Clear index")),
            destructive: true,
          });
          if (!confirmed) return;
          void runAction(
            `remove-repo:${repo.canonicalPath}`,
            () =>
              runAtomCommand(
                appAtomRegistry,
                codeGraphEnvironment.removeIndex,
                {
                  environmentId,
                  input: { projectId: project.projectId, repoPath: repo.canonicalPath },
                },
                { reportFailure: false },
              ),
            mNow(msg("Could not clear repository index.")),
          );
        },
      });
    }

    if (actions.length === 0) return;
    const chosen = await chooseOption(
      repoLabel,
      actions.map((action) => ({ title: action.title, selected: false })),
    );
    const selectedAction = actions[chosen];
    if (selectedAction !== undefined) {
      await selectedAction.run();
    }
  };

  return (
    <GroupedSection title={project.projectName}>
      <TextBlock title={summaryParts.join(" · ")} lines={[project.workspaceRoot]} />
      <View
        layout={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 10,
          paddingBottom: 12,
        }}
      >
        <Button
          compact
          tone="primary"
          label={project.indexedCount > 0 ? m(msg("Reindex")) : m(msg("Index"))}
          disabled={!permissions.canIndex || !binaryInstalled || busy}
          onPress={handleIndexProject}
        />
        <Button
          compact
          tone="secondary"
          label={m(msg("Sync"))}
          disabled={!permissions.canSync || !binaryInstalled || busy}
          onPress={handleSyncProject}
        />
        <Button
          compact
          tone="danger"
          label={m(msg("Clear index"))}
          disabled={!permissions.canRemoveIndex || project.totalDbBytes === 0 || busy}
          onPress={() => void handleClearProject()}
        />
      </View>

      {project.repos.length > 0 ? (
        <GroupedRow
          icon={expanded ? "chevron.up" : "chevron.down"}
          title={
            expanded
              ? m(msg("Hide repositories"))
              : m(msg`Show repositories (${{ count: project.repos.length }})`)
          }
          onPress={() => setExpanded((value) => !value)}
        />
      ) : null}

      {expanded
        ? project.repos.map((repo) => {
            const detailParts: string[] = [];
            if (repo.dbBytes > 0) detailParts.push(formatBytes(repo.dbBytes));
            if (repo.isWorktree) detailParts.push(m(msg("Worktree")));
            if (repo.lastError !== null) detailParts.push(repo.lastError);
            const hasActions =
              repo.state !== "skipped_non_git" &&
              ((permissions.canIndex && binaryInstalled) ||
                (permissions.canSync && binaryInstalled) ||
                (permissions.canCancelQueue &&
                  (repo.state === "queued" || repo.state === "indexing")) ||
                (permissions.canRemoveIndex && (repo.dbBytes > 0 || repo.state === "ready")));
            return (
              <GroupedRow
                key={repo.canonicalPath}
                icon={repo.isWorktree ? "square.on.square" : "folder"}
                title={repo.relativeLabel || repo.canonicalPath}
                detail={formatRepoStateLabel(repo.state, m)}
                {...(detailParts.length === 0 ? {} : { subtitle: detailParts.join(" · ") })}
                {...(hasActions ? { onPress: () => void handleRepoPress(repo) } : {})}
              />
            );
          })
        : null}
    </GroupedSection>
  );
}
