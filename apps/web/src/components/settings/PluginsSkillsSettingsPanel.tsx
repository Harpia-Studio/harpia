import type {
  EnvironmentId,
  PluginCatalogItem,
  PluginRepoType,
  PluginsContextBudget,
  PluginSkillBrief,
  PluginSkillEntry,
  PluginSourceSummary,
  SkillInvocationMode,
  SkillInvocationModeUpdate,
} from "@harpia/contracts";
import { useAtomValue } from "@effect/atom-react";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  BookOpenIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  EyeIcon,
  FolderGit2Icon,
  FolderIcon,
  PackageIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  Trash2Icon,
  WebhookIcon,
  WrenchIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { AddPluginSourceDialog } from "./AddPluginSourceDialog";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { SkillDialog, type SkillDialogTarget } from "./SkillDialog";

const REMOVE_CONFIRM_MS = 3500;

export function PluginsSkillsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="plugins-and-skills" title={gt`Plugins & skills`}>
          {null}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <PluginsSkillsSections
      key={environment.environmentId}
      environmentId={environment.environmentId}
    />
  );
}

function matchesSearch(query: string, values: ReadonlyArray<string | undefined>): boolean {
  if (!query) return true;
  return values.some((value) => value !== undefined && value.toLowerCase().includes(query));
}

function filterSource(source: PluginSourceSummary, query: string): PluginSourceSummary | null {
  if (!query) return source;
  if (matchesSearch(query, [source.name, source.urlOrPath])) {
    return source;
  }
  const matchingPlugins = source.plugins.filter((plugin) =>
    matchesSearch(query, [
      plugin.name,
      plugin.displayName,
      plugin.description,
      plugin.category,
      ...plugin.skills.flatMap((skill) => [skill.name, skill.description]),
    ]),
  );
  if (matchingPlugins.length === 0) return null;
  return { ...source, plugins: matchingPlugins };
}

function filterSkill(skill: PluginSkillEntry, query: string): boolean {
  if (!query) return true;
  return matchesSearch(query, [
    skill.name,
    skill.description,
    skill.pluginName,
    skill.sourceName,
    ...(skill.providers ?? []),
  ]);
}

function PluginsSkillsSections({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const canManage = useAtomValue(
    serverEnvironment.pluginsSetSkillMode.permissionAtom(environmentId),
  );

  const overviewQuery = useEnvironmentQuery(
    serverEnvironment.pluginsOverview({ environmentId, input: {} }),
    m,
  );
  const addSource = useAtomCommand(serverEnvironment.pluginsAddSource, { reportFailure: false });
  const syncSource = useAtomCommand(serverEnvironment.pluginsSyncSource, { reportFailure: false });
  const removeSource = useAtomCommand(serverEnvironment.pluginsRemoveSource, {
    reportFailure: false,
  });
  const installPlugin = useAtomCommand(serverEnvironment.pluginsInstall, { reportFailure: false });
  const uninstallPlugin = useAtomCommand(serverEnvironment.pluginsUninstall, {
    reportFailure: false,
  });
  const togglePlugin = useAtomCommand(serverEnvironment.pluginsToggle, { reportFailure: false });
  const removeSkill = useAtomCommand(serverEnvironment.pluginsRemoveSkill, {
    reportFailure: false,
  });
  const setSkillMode = useAtomCommand(serverEnvironment.pluginsSetSkillMode, {
    reportFailure: false,
  });
  const setPluginSkillsMode = useAtomCommand(serverEnvironment.pluginsSetPluginSkillsMode, {
    reportFailure: false,
  });

  const [searchText, setSearchText] = useState("");
  const [activeTab, setActiveTab] = useState<"all" | "repos" | "skills">("all");
  const [addSourceSessionId, setAddSourceSessionId] = useState<number | null>(null);
  const [skillDialog, setSkillDialog] = useState<{
    readonly target: SkillDialogTarget;
    readonly sessionId: number;
  } | null>(null);
  const nextSessionIdRef = useRef(0);

  const [expandedSources, setExpandedSources] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedPlugins, setExpandedPlugins] = useState<ReadonlySet<string>>(() => new Set());
  const [discoveredExpanded, setDiscoveredExpanded] = useState(false);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [armedRemoveKey, setArmedRemoveKey] = useState<string | null>(null);
  const removeTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- clears the inline remove-confirmation timeout on unmount
  useEffect(() => {
    return () => {
      if (removeTimerRef.current !== null) {
        window.clearTimeout(removeTimerRef.current);
      }
    };
  }, []);

  const refreshOverview = () => {
    overviewQuery.refresh();
  };

  const setBusy = (key: string, active: boolean) => {
    setBusyKeys((current) => {
      const next = new Set(current);
      if (active) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  };

  const armRemove = (key: string) => {
    if (removeTimerRef.current !== null) {
      window.clearTimeout(removeTimerRef.current);
    }
    setArmedRemoveKey(key);
    removeTimerRef.current = window.setTimeout(() => {
      removeTimerRef.current = null;
      setArmedRemoveKey((current) => (current === key ? null : current));
    }, REMOVE_CONFIRM_MS);
  };

  const clearArmedRemove = () => {
    if (removeTimerRef.current !== null) {
      window.clearTimeout(removeTimerRef.current);
      removeTimerRef.current = null;
    }
    setArmedRemoveKey(null);
  };

  const openAddSourceDialog = () => {
    nextSessionIdRef.current += 1;
    setAddSourceSessionId(nextSessionIdRef.current);
  };

  const openSkillDialog = (target: SkillDialogTarget) => {
    nextSessionIdRef.current += 1;
    setSkillDialog({ target, sessionId: nextSessionIdRef.current });
  };

  const toggleSourceExpanded = (sourceId: string) => {
    setExpandedSources((current) => {
      const next = new Set(current);
      if (next.has(sourceId)) {
        next.delete(sourceId);
      } else {
        next.add(sourceId);
      }
      return next;
    });
  };

  const togglePluginSkillsExpanded = (pluginKey: string) => {
    setExpandedPlugins((current) => {
      const next = new Set(current);
      if (next.has(pluginKey)) {
        next.delete(pluginKey);
      } else {
        next.add(pluginKey);
      }
      return next;
    });
  };

  const handleSyncSource = async (source: PluginSourceSummary) => {
    const key = `sync:${source.id}`;
    setBusy(key, true);
    const result = await syncSource({ environmentId, input: { sourceId: source.id } });
    setBusy(key, false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Failed to sync ${{ source: source.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshOverview();
    toastManager.add({
      type: "success",
      title: gt`Synced ${{ source: source.name }}`,
    });
  };

  const handleRemoveSource = async (source: PluginSourceSummary) => {
    clearArmedRemove();
    const key = `remove-source:${source.id}`;
    setBusy(key, true);
    const result = await removeSource({ environmentId, input: { sourceId: source.id } });
    setBusy(key, false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Failed to remove ${{ source: source.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshOverview();
    toastManager.add({
      type: "success",
      title: gt`Removed ${{ source: source.name }}`,
    });
  };

  const handleInstallPlugin = async (source: PluginSourceSummary, plugin: PluginCatalogItem) => {
    const key = `plugin:${source.id}:${plugin.name}`;
    const addSourceKey = `add-source:${source.id}`;
    if (busyKeys.has(key) || busyKeys.has(addSourceKey)) return;
    setBusy(key, true);
    let sourceId = source.id;
    let sourceAdded = false;
    if (!source.managed) {
      setBusy(addSourceKey, true);
      const added = await addSource({
        environmentId,
        input: { urlOrPath: source.urlOrPath, name: source.name },
      });
      setBusy(addSourceKey, false);
      if (added._tag === "Failure") {
        setBusy(key, false);
        toastManager.add({
          type: "error",
          title: gt`Failed to add ${{ source: source.name }}`,
          description: formatEnvironmentQueryError(added.cause, m),
        });
        return;
      }
      sourceId = added.value.id;
      sourceAdded = true;
    }

    const result = await installPlugin({
      environmentId,
      input: { sourceId, pluginName: plugin.name },
    });
    setBusy(key, false);

    if (result._tag === "Failure") {
      if (sourceAdded) {
        refreshOverview();
      }
      toastManager.add({
        type: "error",
        title: gt`Failed to install ${{ plugin: plugin.displayName ?? plugin.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshOverview();
    toastManager.add({
      type: "success",
      title: gt`Installed ${{ plugin: plugin.displayName ?? plugin.name }}`,
    });
  };

  const handleInstallAll = async (source: PluginSourceSummary) => {
    const targets = source.plugins.filter((plugin) => !plugin.installed);
    if (targets.length === 0) return;
    const key = `install-all:${source.id}`;
    setBusy(key, true);

    let installedCount = 0;
    let firstError: string | null = null;
    for (const plugin of targets) {
      const result = await installPlugin({
        environmentId,
        input: { sourceId: source.id, pluginName: plugin.name },
      });
      if (result._tag === "Success") {
        installedCount += 1;
      } else if (firstError === null) {
        firstError = formatEnvironmentQueryError(result.cause, m);
      }
    }

    setBusy(key, false);
    refreshOverview();
    if (firstError !== null) {
      toastManager.add({
        type: "error",
        title: gt`${plural(
          { count: targets.length },
          {
            one: part`Installed ${{ installed: installedCount }} of ${{ count: targets.length }} plugin`,
            other: part`Installed ${{ installed: installedCount }} of ${{ count: targets.length }} plugins`,
          },
        )}`,
        description: firstError,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`${plural(
        { count: installedCount },
        {
          one: part`Installed ${{ count: installedCount }} plugin from ${{ source: source.name }}`,
          other: part`Installed ${{ count: installedCount }} plugins from ${{ source: source.name }}`,
        },
      )}`,
    });
  };

  const handleUninstallPlugin = async (source: PluginSourceSummary, plugin: PluginCatalogItem) => {
    const key = `plugin:${source.id}:${plugin.name}`;
    const addSourceKey = `add-source:${source.id}`;
    if (busyKeys.has(key) || busyKeys.has(addSourceKey)) return;
    setBusy(key, true);
    let sourceId = source.id;
    let sourceAdded = false;
    if (!source.managed) {
      setBusy(addSourceKey, true);
      const added = await addSource({
        environmentId,
        input: { urlOrPath: source.urlOrPath, name: source.name },
      });
      setBusy(addSourceKey, false);
      if (added._tag === "Failure") {
        setBusy(key, false);
        toastManager.add({
          type: "error",
          title: gt`Failed to add ${{ source: source.name }}`,
          description: formatEnvironmentQueryError(added.cause, m),
        });
        return;
      }
      sourceId = added.value.id;
      sourceAdded = true;
    }
    const result = await uninstallPlugin({
      environmentId,
      input: { sourceId, pluginName: plugin.name },
    });
    setBusy(key, false);
    if (result._tag === "Failure") {
      if (sourceAdded) {
        refreshOverview();
      }
      toastManager.add({
        type: "error",
        title: gt`Failed to uninstall ${{ plugin: plugin.displayName ?? plugin.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshOverview();
    toastManager.add({
      type: "success",
      title: gt`Uninstalled ${{ plugin: plugin.displayName ?? plugin.name }}`,
    });
  };

  const handleTogglePlugin = async (
    source: PluginSourceSummary,
    plugin: PluginCatalogItem,
    enabled: boolean,
  ) => {
    const key = `plugin:${source.id}:${plugin.name}`;
    const addSourceKey = `add-source:${source.id}`;
    if (busyKeys.has(key) || busyKeys.has(addSourceKey)) return;
    setBusy(key, true);
    let sourceId = source.id;
    let sourceAdded = false;
    if (!source.managed) {
      setBusy(addSourceKey, true);
      const added = await addSource({
        environmentId,
        input: { urlOrPath: source.urlOrPath, name: source.name },
      });
      setBusy(addSourceKey, false);
      if (added._tag === "Failure") {
        setBusy(key, false);
        toastManager.add({
          type: "error",
          title: gt`Failed to add ${{ source: source.name }}`,
          description: formatEnvironmentQueryError(added.cause, m),
        });
        return;
      }
      sourceId = added.value.id;
      sourceAdded = true;
    }
    const result = await togglePlugin({
      environmentId,
      input: { sourceId, pluginName: plugin.name, enabled },
    });
    setBusy(key, false);
    if (result._tag === "Failure") {
      if (sourceAdded) {
        refreshOverview();
      }
      toastManager.add({
        type: "error",
        title: gt`Failed to update ${{ plugin: plugin.displayName ?? plugin.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshOverview();
  };

  const handleSetSkillMode = async (skillName: string, mode: SkillInvocationMode) => {
    const key = `skill:${skillName}`;
    if (busyKeys.has(key)) return;
    setBusy(key, true);
    const result = await setSkillMode({
      environmentId,
      input: { skillName, mode },
    });
    setBusy(key, false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Failed to update ${{ skill: skillName }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshOverview();
  };

  const handleSetBulkSkillModes = async ({
    busyKey,
    label,
    sourceId,
    pluginName,
    skillNames,
    mode,
  }: {
    readonly busyKey: string;
    readonly label: string;
    readonly sourceId?: string | undefined;
    readonly pluginName?: string | undefined;
    readonly skillNames: ReadonlyArray<string>;
    readonly mode: SkillInvocationModeUpdate;
  }) => {
    if (skillNames.length === 0 || busyKeys.has(busyKey)) return;
    setBusy(busyKey, true);
    const result = await setPluginSkillsMode({
      environmentId,
      input: {
        ...(sourceId !== undefined ? { sourceId } : {}),
        ...(pluginName !== undefined ? { pluginName } : {}),
        skillNames: [...skillNames],
        mode,
      },
    });
    setBusy(busyKey, false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Failed to update skills in ${{ target: label }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshOverview();
    const updatedCount = result.value.updatedCount;
    if (mode === "default") {
      toastManager.add({
        type: "success",
        title: gt`${plural(
          { count: updatedCount },
          {
            one: part`Reset ${{ count: updatedCount }} skill in ${{ target: label }} to defaults`,
            other: part`Reset ${{ count: updatedCount }} skills in ${{ target: label }} to defaults`,
          },
        )}`,
      });
      return;
    }
    const modeLabel =
      mode === "auto"
        ? gt({ context: "skill invocation mode, model invokes automatically" })`Auto`
        : mode === "slash_only"
          ? gt({ context: "skill invocation mode, manual slash command only" })`Slash only`
          : gt({ context: "skill invocation mode, disabled" })`Off`;
    toastManager.add({
      type: "success",
      title: gt`${plural(
        { count: updatedCount },
        {
          one: part`Set ${{ count: updatedCount }} skill in ${{ target: label }} to ${{ mode: modeLabel }}`,
          other: part`Set ${{ count: updatedCount }} skills in ${{ target: label }} to ${{ mode: modeLabel }}`,
        },
      )}`,
    });
  };

  const handleRemoveSkill = async (skill: PluginSkillEntry) => {
    clearArmedRemove();
    const key = `skill:${skill.name}`;
    setBusy(key, true);
    const result = await removeSkill({
      environmentId,
      input: { name: skill.name },
    });
    setBusy(key, false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Failed to remove ${{ skill: skill.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshOverview();
    toastManager.add({
      type: "success",
      title: gt`Removed ${{ skill: skill.name }}`,
    });
  };

  const overview = overviewQuery.data;
  const normalizedSearch = searchText.trim().toLowerCase();
  const filteredSources = (overview?.sources ?? []).flatMap((source) => {
    const filtered = filterSource(source, normalizedSearch);
    return filtered === null ? [] : [filtered];
  });
  const filteredStandaloneSkills = (overview?.standaloneSkills ?? []).filter((skill) =>
    filterSkill(skill, normalizedSearch),
  );
  const filteredDiscoveredSkills = (overview?.discoveredSkills ?? []).filter((skill) =>
    filterSkill(skill, normalizedSearch),
  );
  const totalSkillCount = filteredStandaloneSkills.length + filteredDiscoveredSkills.length;
  const showReposSection = activeTab === "all" || activeTab === "repos";
  const showSkillsSection = activeTab === "all" || activeTab === "skills";

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="plugins-and-skills"
        title={gt`Plugins & skills`}
        description={
          <T>
            Manage plugin repositories and individual skills synced to your local coding agents.
          </T>
        }
        headerAction={
          canManage ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => openSkillDialog({ mode: "add" })}>
                <BookOpenIcon aria-hidden />
                <T>Add skill</T>
              </Button>
              <Button size="sm" onClick={openAddSourceDialog}>
                <PlusIcon aria-hidden />
                <T>Add plugin or repo</T>
              </Button>
            </div>
          ) : null
        }
      >
        {overview?.contextBudget ? <ContextBudgetMeter budget={overview.contextBudget} /> : null}
        <div className="flex flex-wrap items-center gap-2 px-3 py-2.5 sm:px-4">
          <div
            role="tablist"
            aria-label={gt`Filter view`}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-muted/50 p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "all"}
              onClick={() => setActiveTab("all")}
              className={
                activeTab === "all"
                  ? "cursor-pointer rounded-md bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs"
                  : "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              }
            >
              <T>All</T>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "repos"}
              onClick={() => setActiveTab("repos")}
              className={
                activeTab === "repos"
                  ? "cursor-pointer rounded-md bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs"
                  : "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              }
            >
              <T>
                Plugins (<Var>{filteredSources.length}</Var>)
              </T>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "skills"}
              onClick={() => setActiveTab("skills")}
              className={
                activeTab === "skills"
                  ? "cursor-pointer rounded-md bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs"
                  : "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              }
            >
              <T>
                Skills (<Var>{totalSkillCount}</Var>)
              </T>
            </button>
          </div>

          <div className="relative flex min-w-48 flex-1 items-center">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute start-2.5 z-10 size-3.5 text-muted-foreground"
            />
            <div className="w-full [&_[data-slot=input]]:ps-8">
              <Input
                type="search"
                size="sm"
                value={searchText}
                placeholder={gt`Search repositories, plugins, or skills…`}
                aria-label={gt`Search repositories, plugins, or skills`}
                onChange={(event) => setSearchText(event.target.value)}
              />
            </div>
          </div>
        </div>
      </SettingsSection>

      {overview === null ? (
        <SettingsSection id="plugins-skills-loading" title={gt`Plugin repositories & marketplaces`}>
          {overviewQuery.error === null ? (
            <SettingsRow
              title={
                <span className="inline-flex items-center gap-2">
                  <Spinner size="sm" tone="muted" />
                  <T>Loading plugins and skills…</T>
                </span>
              }
              role="status"
              aria-live="polite"
              aria-busy="true"
            />
          ) : (
            <SettingsRow
              title={<T>Couldn't load plugins and skills</T>}
              description={overviewQuery.error}
              control={
                <Button size="sm" variant="outline" onClick={refreshOverview}>
                  <T>Retry</T>
                </Button>
              }
            />
          )}
        </SettingsSection>
      ) : (
        <>
          {showReposSection ? (
            <SettingsSection id="plugin-sources" title={gt`Plugin repositories`}>
              {filteredSources.length === 0 ? (
                <SettingsRow
                  title={
                    normalizedSearch ? (
                      <T>No matching repositories or plugins</T>
                    ) : (
                      <T>No plugin repositories yet</T>
                    )
                  }
                  description={
                    normalizedSearch ? (
                      <T>Try a different filter term.</T>
                    ) : (
                      <T>Add a GitHub repo or local folder to browse and install plugins.</T>
                    )
                  }
                  control={
                    !normalizedSearch && canManage ? (
                      <Button size="sm" variant="outline" onClick={openAddSourceDialog}>
                        <PlusIcon aria-hidden />
                        <T>Add plugin or repo</T>
                      </Button>
                    ) : null
                  }
                />
              ) : (
                filteredSources.map((source) => (
                  <PluginSourceCard
                    key={source.id}
                    source={source}
                    canManage={canManage}
                    busyKeys={busyKeys}
                    armedRemoveKey={armedRemoveKey}
                    expanded={normalizedSearch.length > 0 || expandedSources.has(source.id)}
                    expandedPlugins={expandedPlugins}
                    onToggleExpanded={() => toggleSourceExpanded(source.id)}
                    onSync={() => void handleSyncSource(source)}
                    onInstallAll={() => void handleInstallAll(source)}
                    onArmRemove={() => armRemove(`source:${source.id}`)}
                    onConfirmRemove={() => void handleRemoveSource(source)}
                    onInstallPlugin={(plugin) => void handleInstallPlugin(source, plugin)}
                    onUninstallPlugin={(plugin) => void handleUninstallPlugin(source, plugin)}
                    onTogglePlugin={(plugin, enabled) =>
                      void handleTogglePlugin(source, plugin, enabled)
                    }
                    onSetSkillMode={(skillName, mode) => void handleSetSkillMode(skillName, mode)}
                    onSetSourceSkillsMode={(mode) =>
                      void handleSetBulkSkillModes({
                        busyKey: `bulk-source:${source.id}`,
                        label: source.name,
                        sourceId: source.id,
                        skillNames: source.plugins
                          .filter((plugin) => plugin.installed)
                          .flatMap((plugin) => plugin.skills.map((skill) => skill.name)),
                        mode,
                      })
                    }
                    onSetPluginSkillsMode={(plugin, mode) =>
                      void handleSetBulkSkillModes({
                        busyKey: `bulk-plugin:${source.id}:${plugin.name}`,
                        label: plugin.displayName ?? plugin.name,
                        sourceId: source.id,
                        pluginName: plugin.name,
                        skillNames: plugin.skills.map((skill) => skill.name),
                        mode,
                      })
                    }
                    onToggleSkillsExpanded={togglePluginSkillsExpanded}
                    onInspectSkill={(skill) =>
                      openSkillDialog({
                        mode: "view",
                        name: skill.name,
                        path: skill.path,
                        invocationMode: skill.invocationMode,
                        descriptionCharCount: skill.descriptionCharCount,
                      })
                    }
                  />
                ))
              )}
            </SettingsSection>
          ) : null}

          {showSkillsSection ? (
            <SettingsSection id="individual-skills" title={gt`Individual skills`}>
              <div className="divide-y divide-border/60">
                <div className="px-3 py-2.5 sm:px-4">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <T>Managed skills</T>
                    </h3>
                    <Badge size="sm" variant="secondary">
                      {filteredStandaloneSkills.length}
                    </Badge>
                  </div>
                </div>

                {filteredStandaloneSkills.length === 0 ? (
                  <SettingsRow
                    title={
                      normalizedSearch ? (
                        <T>No matching managed skills</T>
                      ) : (
                        <T>No managed skills yet</T>
                      )
                    }
                    description={
                      normalizedSearch ? (
                        <T>Try a different filter term.</T>
                      ) : (
                        <T>Create a custom SKILL.md or import one from a local folder or GitHub.</T>
                      )
                    }
                    control={
                      !normalizedSearch && canManage ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => openSkillDialog({ mode: "add" })}
                        >
                          <BookOpenIcon aria-hidden />
                          <T>Add skill</T>
                        </Button>
                      ) : null
                    }
                  />
                ) : (
                  filteredStandaloneSkills.map((skill) => {
                    const busy = busyKeys.has(`skill:${skill.name}`);
                    const removeArmed = armedRemoveKey === `skill:${skill.name}`;
                    return (
                      <SkillEntryRow
                        key={`managed:${skill.name}`}
                        skill={skill}
                        managed
                        canManage={canManage}
                        busy={busy}
                        removeArmed={removeArmed}
                        onSetMode={(mode) => void handleSetSkillMode(skill.name, mode)}
                        onView={() =>
                          openSkillDialog({
                            mode: "view",
                            name: skill.name,
                            path: skill.path,
                            invocationMode: resolveSkillInvocationMode(skill),
                            descriptionCharCount: skill.descriptionCharCount,
                          })
                        }
                        onEdit={() =>
                          openSkillDialog({
                            mode: "view",
                            name: skill.name,
                            path: skill.path,
                            startEditing: true,
                            invocationMode: resolveSkillInvocationMode(skill),
                            descriptionCharCount: skill.descriptionCharCount,
                          })
                        }
                        onArmRemove={() => armRemove(`skill:${skill.name}`)}
                        onConfirmRemove={() => void handleRemoveSkill(skill)}
                      />
                    );
                  })
                )}

                <div className="px-3 py-2.5 sm:px-4">
                  <button
                    type="button"
                    className="flex w-full cursor-pointer items-center justify-between gap-2 text-start"
                    aria-expanded={normalizedSearch ? true : discoveredExpanded}
                    onClick={() => setDiscoveredExpanded((current) => !current)}
                  >
                    <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {normalizedSearch || discoveredExpanded ? (
                        <ChevronDownIcon aria-hidden className="size-3.5" />
                      ) : (
                        <ChevronRightIcon aria-hidden className="size-3.5" />
                      )}
                      <T>Discovered skills</T>
                    </span>
                    <Badge size="sm" variant="outline">
                      {filteredDiscoveredSkills.length}
                    </Badge>
                  </button>
                </div>

                {normalizedSearch || discoveredExpanded ? (
                  filteredDiscoveredSkills.length === 0 ? (
                    <SettingsRow
                      title={
                        normalizedSearch ? (
                          <T>No matching discovered skills</T>
                        ) : (
                          <T>No discovered skills found</T>
                        )
                      }
                      description={
                        <T>
                          Skills found in <code>~/.agents/skills</code>,{" "}
                          <code>~/.claude/skills</code>, <code>~/.gemini/config/skills</code>, or
                          reported by providers appear here.
                        </T>
                      }
                    />
                  ) : (
                    filteredDiscoveredSkills.map((skill) => {
                      const busy = busyKeys.has(`skill:${skill.name}`);
                      return (
                        <SkillEntryRow
                          key={`discovered:${skill.name}:${skill.path}`}
                          skill={skill}
                          managed={false}
                          canManage={canManage}
                          busy={busy}
                          removeArmed={false}
                          onSetMode={(mode) => void handleSetSkillMode(skill.name, mode)}
                          onView={() =>
                            openSkillDialog({
                              mode: "view",
                              name: skill.name,
                              path: skill.path,
                              invocationMode: resolveSkillInvocationMode(skill),
                              descriptionCharCount: skill.descriptionCharCount,
                            })
                          }
                        />
                      );
                    })
                  )
                ) : null}
              </div>
            </SettingsSection>
          ) : null}

          {overview.agentTargets.length > 0 ? (
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-xs text-muted-foreground">
              <T>Syncing to:</T>
              {overview.agentTargets.map((target) => (
                <span
                  key={`${target.agent}:${target.path}`}
                  className="inline-flex items-center gap-1.5"
                >
                  <span
                    aria-hidden
                    className={
                      target.active
                        ? "size-1.5 shrink-0 rounded-full bg-success"
                        : "size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
                    }
                  />
                  <span>{target.agent}</span>
                  <code className="font-mono text-2xs">{target.path}</code>
                </span>
              ))}
            </p>
          ) : null}
        </>
      )}

      <AddPluginSourceDialog
        open={addSourceSessionId !== null}
        sessionId={addSourceSessionId ?? 0}
        onClose={(closedSessionId) =>
          setAddSourceSessionId((current) => (current === closedSessionId ? null : current))
        }
        environmentId={environmentId}
        onAdded={refreshOverview}
      />

      <SkillDialog
        target={skillDialog?.target ?? null}
        sessionId={skillDialog?.sessionId ?? 0}
        environmentId={environmentId}
        canManage={canManage}
        onClose={(closedSessionId) =>
          setSkillDialog((current) => (current?.sessionId === closedSessionId ? null : current))
        }
        onChanged={refreshOverview}
      />
    </SettingsPageContainer>
  );
}

function resolveSkillInvocationMode(
  skill: Pick<PluginSkillBrief, "invocationMode"> & { readonly enabled?: boolean },
): SkillInvocationMode {
  if (skill.invocationMode) return skill.invocationMode;
  return skill.enabled === false ? "off" : "auto";
}

function ContextBudgetMeter({ budget }: { readonly budget: PluginsContextBudget }) {
  const gt = useGT();
  const tone =
    budget.autoCharCount >= budget.budgetThresholdChars
      ? "danger"
      : budget.autoCharCount >= budget.warningThresholdChars
        ? "warning"
        : "normal";
  const fillPercent =
    budget.budgetThresholdChars > 0
      ? Math.min(100, Math.round((budget.autoCharCount / budget.budgetThresholdChars) * 100))
      : 0;
  const formattedUsed = budget.autoCharCount.toLocaleString();
  const formattedLimit = budget.budgetThresholdChars.toLocaleString();

  return (
    <div className="space-y-2 border-b border-border/60 px-3 py-3 sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-foreground">
            <T>Skill context budget</T>
          </span>
          {tone === "danger" ? (
            <Badge size="sm" variant="error">
              <T>Over budget</T>
            </Badge>
          ) : tone === "warning" ? (
            <Badge size="sm" variant="warning">
              <T>Near limit</T>
            </Badge>
          ) : null}
        </div>
        <span className="font-mono text-xs text-muted-foreground">
          {gt`${{ used: formattedUsed }} / ${{ limit: formattedLimit }} chars`}
        </span>
      </div>

      <div
        role="meter"
        aria-label={gt`Skill context budget`}
        aria-valuemin={0}
        aria-valuemax={budget.budgetThresholdChars}
        aria-valuenow={budget.autoCharCount}
        aria-valuetext={gt`${{ used: formattedUsed }} of ${{ limit: formattedLimit }} characters`}
        className="h-2 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className={
            tone === "danger"
              ? "h-full rounded-full bg-destructive transition-[width] duration-200"
              : tone === "warning"
                ? "h-full rounded-full bg-warning transition-[width] duration-200"
                : "h-full rounded-full bg-primary transition-[width] duration-200"
          }
          style={{ width: `${fillPercent}%` }}
        />
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            className={
              tone === "danger"
                ? "size-1.5 shrink-0 rounded-full bg-destructive"
                : tone === "warning"
                  ? "size-1.5 shrink-0 rounded-full bg-warning"
                  : "size-1.5 shrink-0 rounded-full bg-primary"
            }
          />
          {gt`${plural(
            { count: budget.autoSkillCount },
            {
              one: part`${{ count: budget.autoSkillCount }} Auto skill (${{ chars: formattedUsed }} chars)`,
              other: part`${{ count: budget.autoSkillCount }} Auto skills (${{ chars: formattedUsed }} chars)`,
            },
          )}`}
        </span>
        <span>
          {gt`${plural(
            { count: budget.slashOnlySkillCount },
            {
              one: part`${{ count: budget.slashOnlySkillCount }} Slash only (0 context tokens)`,
              other: part`${{ count: budget.slashOnlySkillCount }} Slash only (0 context tokens)`,
            },
          )}`}
        </span>
        <span>
          {gt`${plural(
            { count: budget.offSkillCount },
            {
              one: part`${{ count: budget.offSkillCount }} Off`,
              other: part`${{ count: budget.offSkillCount }} Off`,
            },
          )}`}
        </span>
      </div>
    </div>
  );
}

function SkillModeToggleGroup({
  skillName,
  mode,
  disabled,
  onChange,
}: {
  readonly skillName: string;
  readonly mode: SkillInvocationMode;
  readonly disabled: boolean;
  readonly onChange: (mode: SkillInvocationMode) => void;
}) {
  const gt = useGT();

  return (
    <ToggleGroup
      variant="segmented"
      size="segmented"
      aria-label={gt`Invocation mode for ${{ skill: skillName }}`}
      value={[mode]}
      disabled={disabled}
      onValueChange={(values) => {
        const next = values[0];
        if ((next === "auto" || next === "slash_only" || next === "off") && next !== mode) {
          onChange(next);
        }
      }}
    >
      <ToggleGroupItem value="auto">
        {gt({ context: "skill invocation mode, model invokes automatically" })`Auto`}
      </ToggleGroupItem>
      <ToggleGroupItem value="slash_only">
        {gt({ context: "skill invocation mode, manual slash command only" })`Slash only`}
      </ToggleGroupItem>
      <ToggleGroupItem value="off">
        {gt({ context: "skill invocation mode, disabled" })`Off`}
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

function BulkSkillModeActions({
  disabled,
  busy,
  onSetMode,
}: {
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly onSetMode: (mode: SkillInvocationModeUpdate) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button
        size="xs"
        variant="outline"
        disabled={disabled}
        aria-busy={busy}
        onClick={() => onSetMode("slash_only")}
      >
        <T>Set all Slash-only</T>
      </Button>
      <Button
        size="xs"
        variant="outline"
        disabled={disabled}
        aria-busy={busy}
        onClick={() => onSetMode("auto")}
      >
        <T>Set all Auto</T>
      </Button>
      <Button
        size="xs"
        variant="outline"
        disabled={disabled}
        aria-busy={busy}
        onClick={() => onSetMode("default")}
      >
        <T>Reset to defaults</T>
      </Button>
    </div>
  );
}

function repoTypeLabel(repoType: PluginRepoType) {
  switch (repoType) {
    case "marketplace":
      return <T>Marketplace</T>;
    case "single-plugin":
    case "multi-plugin":
      return <T>Plugin</T>;
    case "skills-only":
      return <T>Skills</T>;
  }
}

function PluginSourceCard({
  source,
  canManage,
  busyKeys,
  armedRemoveKey,
  expanded,
  expandedPlugins,
  onToggleExpanded,
  onSync,
  onInstallAll,
  onArmRemove,
  onConfirmRemove,
  onInstallPlugin,
  onUninstallPlugin,
  onTogglePlugin,
  onSetSkillMode,
  onSetSourceSkillsMode,
  onSetPluginSkillsMode,
  onToggleSkillsExpanded,
  onInspectSkill,
}: {
  readonly source: PluginSourceSummary;
  readonly canManage: boolean;
  readonly busyKeys: ReadonlySet<string>;
  readonly armedRemoveKey: string | null;
  readonly expanded: boolean;
  readonly expandedPlugins: ReadonlySet<string>;
  readonly onToggleExpanded: () => void;
  readonly onSync: () => void;
  readonly onInstallAll: () => void;
  readonly onArmRemove: () => void;
  readonly onConfirmRemove: () => void;
  readonly onInstallPlugin: (plugin: PluginCatalogItem) => void;
  readonly onUninstallPlugin: (plugin: PluginCatalogItem) => void;
  readonly onTogglePlugin: (plugin: PluginCatalogItem, enabled: boolean) => void;
  readonly onSetSkillMode: (skillName: string, mode: SkillInvocationMode) => void;
  readonly onSetSourceSkillsMode: (mode: SkillInvocationModeUpdate) => void;
  readonly onSetPluginSkillsMode: (
    plugin: PluginCatalogItem,
    mode: SkillInvocationModeUpdate,
  ) => void;
  readonly onToggleSkillsExpanded: (pluginKey: string) => void;
  readonly onInspectSkill: (skill: PluginSkillBrief) => void;
}) {
  const gt = useGT();
  const syncing = busyKeys.has(`sync:${source.id}`);
  const installingAll = busyKeys.has(`install-all:${source.id}`);
  const removing = busyKeys.has(`remove-source:${source.id}`);
  const addingSource = busyKeys.has(`add-source:${source.id}`);
  const bulkUpdatingSource = busyKeys.has(`bulk-source:${source.id}`);
  const sourceBusy = syncing || installingAll || removing || addingSource || bulkUpdatingSource;
  const removeArmed = armedRemoveKey === `source:${source.id}`;
  const activeCount = source.plugins.filter((plugin) => plugin.installed && plugin.enabled).length;
  const uninstalledCount = source.plugins.filter((plugin) => !plugin.installed).length;
  const installedSkillsCount = source.plugins
    .filter((plugin) => plugin.installed)
    .reduce((sum, plugin) => sum + plugin.skills.length, 0);
  const totalSkills = source.plugins.reduce((sum, plugin) => sum + plugin.skills.length, 0);
  const shortSha = source.commitSha ? source.commitSha.slice(0, 7) : null;

  return (
    <div className="divide-y divide-border/50">
      <div className="flex items-center justify-between gap-3 px-3 py-2.5 sm:px-4">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggleExpanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-start"
        >
          {expanded ? (
            <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          {source.kind === "git" ? (
            <FolderGit2Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-medium text-foreground">{source.name}</span>
              <Badge size="sm" variant="secondary">
                {repoTypeLabel(source.repoType)}
              </Badge>
              {shortSha ? (
                <span className="font-mono text-2xs text-muted-foreground">{shortSha}</span>
              ) : null}
              <span className="text-xs text-muted-foreground">
                {gt`${{ active: activeCount }}/${{ total: source.plugins.length }} active · ${plural(
                  { count: totalSkills },
                  {
                    one: part`${{ count: totalSkills }} skill`,
                    other: part`${{ count: totalSkills }} skills`,
                  },
                )}`}
              </span>
            </div>
            <p className="truncate font-mono text-2xs text-muted-foreground/80">
              {source.urlOrPath}
            </p>
            {source.error ? (
              <p className="text-xs text-destructive-foreground">{source.error}</p>
            ) : null}
          </div>
        </button>

        {canManage && source.managed ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {source.kind === "git" ? (
              <Button
                size="xs"
                variant="outline"
                disabled={sourceBusy}
                aria-busy={syncing}
                onClick={onSync}
              >
                <RefreshCwIcon aria-hidden className={syncing ? "animate-spin" : undefined} />
                <T>Sync</T>
              </Button>
            ) : null}
            {uninstalledCount > 0 ? (
              <Button
                size="xs"
                variant="outline"
                disabled={sourceBusy}
                aria-busy={installingAll}
                onClick={onInstallAll}
              >
                <DownloadIcon aria-hidden />
                <T>Install all</T>
              </Button>
            ) : null}
            {removeArmed ? (
              <Button
                size="xs"
                variant="destructive"
                disabled={sourceBusy}
                aria-busy={removing}
                onClick={onConfirmRemove}
              >
                <T>Remove?</T>
              </Button>
            ) : (
              <Button
                size="icon-xs"
                variant="ghost-destructive"
                disabled={sourceBusy}
                aria-label={gt`Remove ${{ source: source.name }}`}
                onClick={onArmRemove}
              >
                <Trash2Icon aria-hidden />
              </Button>
            )}
          </div>
        ) : null}
      </div>

      {canManage && installedSkillsCount > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/10 px-3 py-2 sm:px-4">
          <span className="text-xs text-muted-foreground">
            <T>Installed skills:</T>
          </span>
          <BulkSkillModeActions
            disabled={sourceBusy}
            busy={bulkUpdatingSource}
            onSetMode={onSetSourceSkillsMode}
          />
        </div>
      ) : null}

      {expanded ? (
        source.plugins.length === 0 ? (
          <div className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
            <T>No plugins found in this source.</T>
          </div>
        ) : (
          <div className="divide-y divide-border/40 bg-muted/15">
            {source.plugins.map((plugin) => {
              const pluginKey = `${source.id}:${plugin.name}`;
              const bulkPluginBusy = busyKeys.has(`bulk-plugin:${source.id}:${plugin.name}`);
              const pluginBusy =
                busyKeys.has(`plugin:${source.id}:${plugin.name}`) || bulkPluginBusy || sourceBusy;
              const pluginExpanded = expandedPlugins.has(pluginKey);
              return (
                <PluginCatalogRow
                  key={plugin.pluginId}
                  plugin={plugin}
                  canManage={canManage}
                  busy={pluginBusy}
                  bulkBusy={bulkPluginBusy}
                  busyKeys={busyKeys}
                  expanded={pluginExpanded}
                  onInstall={() => onInstallPlugin(plugin)}
                  onUninstall={() => onUninstallPlugin(plugin)}
                  onToggle={(enabled) => onTogglePlugin(plugin, enabled)}
                  onSetSkillMode={onSetSkillMode}
                  onSetPluginSkillsMode={(mode) => onSetPluginSkillsMode(plugin, mode)}
                  onToggleExpanded={() => onToggleSkillsExpanded(pluginKey)}
                  onInspectSkill={onInspectSkill}
                />
              );
            })}
          </div>
        )
      ) : null}
    </div>
  );
}

function PluginCatalogRow({
  plugin,
  canManage,
  busy,
  bulkBusy,
  busyKeys,
  expanded,
  onInstall,
  onUninstall,
  onToggle,
  onSetSkillMode,
  onSetPluginSkillsMode,
  onToggleExpanded,
  onInspectSkill,
}: {
  readonly plugin: PluginCatalogItem;
  readonly canManage: boolean;
  readonly busy: boolean;
  readonly bulkBusy: boolean;
  readonly busyKeys: ReadonlySet<string>;
  readonly expanded: boolean;
  readonly onInstall: () => void;
  readonly onUninstall: () => void;
  readonly onToggle: (enabled: boolean) => void;
  readonly onSetSkillMode: (skillName: string, mode: SkillInvocationMode) => void;
  readonly onSetPluginSkillsMode: (mode: SkillInvocationModeUpdate) => void;
  readonly onToggleExpanded: () => void;
  readonly onInspectSkill: (skill: PluginSkillBrief) => void;
}) {
  const gt = useGT();
  const title = plugin.displayName ?? plugin.name;

  return (
    <div className="px-3 py-2.5 ps-8 sm:px-4 sm:ps-10">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <PackageIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="text-sm font-medium text-foreground">{title}</span>
            {plugin.version ? (
              <span className="font-mono text-2xs text-muted-foreground">{`v${plugin.version}`}</span>
            ) : null}
            {plugin.category ? (
              <Badge size="sm" variant="secondary">
                {plugin.category}
              </Badge>
            ) : null}
          </div>

          {plugin.description ? (
            <p className="line-clamp-1 max-w-2xl text-xs text-muted-foreground">
              {plugin.description}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2.5 text-xs text-muted-foreground">
            {plugin.skills.length > 0 ? (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={onToggleExpanded}
                className="inline-flex cursor-pointer items-center gap-1 font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                {expanded ? (
                  <ChevronDownIcon aria-hidden className="size-3.5" />
                ) : (
                  <ChevronRightIcon aria-hidden className="size-3.5" />
                )}
                {gt`${plural(
                  { count: plugin.skills.length },
                  {
                    one: part`${{ count: plugin.skills.length }} skill`,
                    other: part`${{ count: plugin.skills.length }} skills`,
                  },
                )}`}
              </button>
            ) : null}
            {plugin.hookCount > 0 ? (
              <span className="inline-flex items-center gap-1">
                <WebhookIcon aria-hidden className="size-3" />
                {gt`${plural(
                  { count: plugin.hookCount },
                  {
                    one: part`${{ count: plugin.hookCount }} hook`,
                    other: part`${{ count: plugin.hookCount }} hooks`,
                  },
                )}`}
              </span>
            ) : null}
            {plugin.mcpServerNames.length > 0 ? (
              <SharedTooltipTrigger
                label={plugin.mcpServerNames.join(", ")}
                render={
                  <span
                    tabIndex={0}
                    className="inline-flex items-center gap-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                <WrenchIcon aria-hidden className="size-3" />
                {gt`${plural(
                  { count: plugin.mcpServerNames.length },
                  {
                    one: part`${{ count: plugin.mcpServerNames.length }} MCP`,
                    other: part`${{ count: plugin.mcpServerNames.length }} MCPs`,
                  },
                )}`}
              </SharedTooltipTrigger>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {plugin.installed ? (
            <>
              <Switch
                size="sm"
                checked={plugin.enabled}
                disabled={!canManage || busy}
                aria-label={gt`Enable ${{ plugin: title }}`}
                onCheckedChange={(checked) => onToggle(checked)}
              />
              {canManage ? (
                <Button
                  size="icon-xs"
                  variant="ghost-destructive"
                  disabled={busy}
                  aria-busy={busy}
                  aria-label={gt`Uninstall ${{ plugin: title }}`}
                  onClick={onUninstall}
                >
                  <Trash2Icon aria-hidden />
                </Button>
              ) : null}
            </>
          ) : canManage ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              aria-busy={busy}
              onClick={onInstall}
            >
              <DownloadIcon aria-hidden />
              <T>Install</T>
            </Button>
          ) : (
            <Badge size="sm" variant="outline">
              <T>Not installed</T>
            </Badge>
          )}
        </div>
      </div>

      {plugin.installed && canManage && plugin.skills.length > 0 ? (
        <div className="mt-2">
          <BulkSkillModeActions disabled={busy} busy={bulkBusy} onSetMode={onSetPluginSkillsMode} />
        </div>
      ) : null}

      {expanded && plugin.skills.length > 0 ? (
        <div className="mt-2.5 grid gap-1 border-s border-border/60 ps-3">
          {plugin.skills.map((skill) => {
            const skillBusy = busy || busyKeys.has(`skill:${skill.name}`);
            return (
              <div
                key={skill.path}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-accent/50"
              >
                <button
                  type="button"
                  onClick={() => onInspectSkill(skill)}
                  className="min-w-0 flex-1 cursor-pointer space-y-0.5 text-start"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-medium text-foreground">{skill.name}</span>
                    {skill.descriptionCharCount !== undefined ? (
                      <Badge size="sm" variant="outline">
                        {gt`${{ count: skill.descriptionCharCount }} chars`}
                      </Badge>
                    ) : null}
                    {skill.hasScripts ? (
                      <Badge size="sm" variant="outline">
                        <T>scripts</T>
                      </Badge>
                    ) : null}
                    {skill.hasReferences ? (
                      <Badge size="sm" variant="outline">
                        <T>references</T>
                      </Badge>
                    ) : null}
                  </div>
                  {skill.description ? (
                    <p className="line-clamp-2 text-xs text-muted-foreground">
                      {skill.description}
                    </p>
                  ) : null}
                </button>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {plugin.installed ? (
                    <SkillModeToggleGroup
                      skillName={skill.name}
                      mode={resolveSkillInvocationMode(skill)}
                      disabled={!canManage || skillBusy}
                      onChange={(mode) => onSetSkillMode(skill.name, mode)}
                    />
                  ) : null}
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Inspect ${{ skill: skill.name }}`}
                    onClick={() => onInspectSkill(skill)}
                  >
                    <EyeIcon aria-hidden />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function SkillEntryRow({
  skill,
  managed,
  canManage,
  busy,
  removeArmed,
  onSetMode,
  onView,
  onEdit,
  onArmRemove,
  onConfirmRemove,
}: {
  readonly skill: PluginSkillEntry;
  readonly managed: boolean;
  readonly canManage: boolean;
  readonly busy: boolean;
  readonly removeArmed: boolean;
  readonly onSetMode: (mode: SkillInvocationMode) => void;
  readonly onView: () => void;
  readonly onEdit?: () => void;
  readonly onArmRemove?: () => void;
  readonly onConfirmRemove?: () => void;
}) {
  const gt = useGT();

  return (
    <SettingsRow
      title={
        <span className="flex flex-wrap items-center gap-1.5">
          <span>{skill.name}</span>
          {skill.descriptionCharCount !== undefined ? (
            <Badge size="sm" variant="outline">
              {gt`${{ count: skill.descriptionCharCount }} chars`}
            </Badge>
          ) : null}
          {skill.hasScripts ? (
            <Badge size="sm" variant="outline">
              <T>scripts</T>
            </Badge>
          ) : null}
          {skill.hasReferences ? (
            <Badge size="sm" variant="outline">
              <T>references</T>
            </Badge>
          ) : null}
          {(skill.providers ?? []).map((provider) => (
            <Badge key={provider} size="sm" variant="secondary">
              {provider}
            </Badge>
          ))}
        </span>
      }
      description={skill.description}
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <SkillModeToggleGroup
            skillName={skill.name}
            mode={resolveSkillInvocationMode(skill)}
            disabled={!canManage || busy}
            onChange={onSetMode}
          />
          {managed && canManage && onEdit ? (
            <Button size="xs" variant="outline" disabled={busy} onClick={onEdit}>
              <PencilIcon aria-hidden />
              <T>View / Edit</T>
            </Button>
          ) : (
            <Button size="xs" variant="outline" disabled={busy} onClick={onView}>
              <EyeIcon aria-hidden />
              <T>View</T>
            </Button>
          )}
          {managed && canManage && onArmRemove && onConfirmRemove ? (
            removeArmed ? (
              <Button
                size="xs"
                variant="destructive"
                disabled={busy}
                aria-busy={busy}
                onClick={onConfirmRemove}
              >
                <T>Remove?</T>
              </Button>
            ) : (
              <Button
                size="icon-xs"
                variant="ghost-destructive"
                disabled={busy}
                aria-label={gt`Remove ${{ skill: skill.name }}`}
                onClick={onArmRemove}
              >
                <Trash2Icon aria-hidden />
              </Button>
            )
          ) : null}
        </div>
      }
    />
  );
}
