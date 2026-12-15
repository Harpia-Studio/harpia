import type {
  EnvironmentId,
  PluginCatalogItem,
  PluginRepoType,
  PluginSkillBrief,
  PluginSkillEntry,
  PluginSourceSummary,
} from "@harpia/contracts";
import { useAtomValue } from "@effect/atom-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  BookOpenIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  EyeIcon,
  FolderGit2Icon,
  FolderIcon,
  GitCommitHorizontalIcon,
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
  const canManage = useAtomValue(serverEnvironment.pluginsAddSource.permissionAtom(environmentId));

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
  const toggleSkill = useAtomCommand(serverEnvironment.pluginsToggleSkill, {
    reportFailure: false,
  });

  const [searchText, setSearchText] = useState("");
  const [addSourceSessionId, setAddSourceSessionId] = useState<number | null>(null);
  const [skillDialog, setSkillDialog] = useState<{
    readonly target: SkillDialogTarget;
    readonly sessionId: number;
  } | null>(null);
  const nextSessionIdRef = useRef(0);

  const [expandedPlugins, setExpandedPlugins] = useState<ReadonlySet<string>>(() => new Set());
  const [discoveredExpanded, setDiscoveredExpanded] = useState(true);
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

  const handleToggleSkill = async (skill: PluginSkillEntry, enabled: boolean) => {
    const key = `skill:${skill.name}`;
    setBusy(key, true);
    const result = await toggleSkill({
      environmentId,
      input: { name: skill.name, enabled },
    });
    setBusy(key, false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Failed to update ${{ skill: skill.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshOverview();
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

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="plugins-and-skills"
        title={gt`Plugins & skills`}
        description={
          <T>
            Plugins and skills sync to your local agent folders (<code>~/.agents/skills</code>,{" "}
            <code>~/.claude/skills</code>) and respect per-skill switches.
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
        <div className="grid gap-3 px-3 py-3 sm:px-4">
          <div className="relative flex items-center">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute start-2.5 z-10 size-3.5 text-muted-foreground"
            />
            <div className="w-full [&_[data-slot=input]]:ps-8">
              <Input
                type="search"
                size="sm"
                value={searchText}
                placeholder={gt`Filter repositories, plugins, and skills…`}
                aria-label={gt`Filter repositories, plugins, and skills`}
                onChange={(event) => setSearchText(event.target.value)}
              />
            </div>
          </div>

          {overview && overview.agentTargets.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground/80">
                <T>Sync targets:</T>
              </span>
              {overview.agentTargets.map((target) => (
                <SharedTooltipTrigger
                  key={`${target.agent}:${target.path}`}
                  label={target.path}
                  render={
                    <span
                      tabIndex={0}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/30 px-2 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                >
                  <span
                    aria-hidden
                    className={
                      target.active
                        ? "size-1.5 shrink-0 rounded-full bg-success"
                        : "size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
                    }
                  />
                  <span className="font-medium text-foreground">{target.agent}</span>
                  <span className="max-w-44 truncate font-mono text-2xs text-muted-foreground">
                    {target.path}
                  </span>
                </SharedTooltipTrigger>
              ))}
            </div>
          ) : null}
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
          <SettingsSection
            id="plugin-sources"
            title={gt`Plugin repositories & marketplaces`}
            description={
              <T>
                Add GitHub repositories, marketplaces, or local plugin folders to install plugins
                and sync their skills.
              </T>
            }
          >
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
                  expandedPlugins={expandedPlugins}
                  onSync={() => void handleSyncSource(source)}
                  onInstallAll={() => void handleInstallAll(source)}
                  onArmRemove={() => armRemove(`source:${source.id}`)}
                  onConfirmRemove={() => void handleRemoveSource(source)}
                  onInstallPlugin={(plugin) => void handleInstallPlugin(source, plugin)}
                  onUninstallPlugin={(plugin) => void handleUninstallPlugin(source, plugin)}
                  onTogglePlugin={(plugin, enabled) =>
                    void handleTogglePlugin(source, plugin, enabled)
                  }
                  onToggleSkillsExpanded={togglePluginSkillsExpanded}
                  onInspectSkill={(skill) =>
                    openSkillDialog({ mode: "view", name: skill.name, path: skill.path })
                  }
                />
              ))
            )}
          </SettingsSection>

          <SettingsSection
            id="individual-skills"
            title={gt`Individual skills`}
            description={
              <T>
                Manage standalone skills stored by Harpia and inspect skills discovered from local
                agent directories.
              </T>
            }
          >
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
                      onToggle={(enabled) => void handleToggleSkill(skill, enabled)}
                      onView={() =>
                        openSkillDialog({ mode: "view", name: skill.name, path: skill.path })
                      }
                      onEdit={() =>
                        openSkillDialog({
                          mode: "view",
                          name: skill.name,
                          path: skill.path,
                          startEditing: true,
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
                        Skills found in <code>~/.agents/skills</code>, <code>~/.claude/skills</code>
                        , <code>~/.gemini/config/skills</code>, or reported by providers appear
                        here.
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
                        onToggle={(enabled) => void handleToggleSkill(skill, enabled)}
                        onView={() =>
                          openSkillDialog({ mode: "view", name: skill.name, path: skill.path })
                        }
                      />
                    );
                  })
                )
              ) : null}
            </div>
          </SettingsSection>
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
  expandedPlugins,
  onSync,
  onInstallAll,
  onArmRemove,
  onConfirmRemove,
  onInstallPlugin,
  onUninstallPlugin,
  onTogglePlugin,
  onToggleSkillsExpanded,
  onInspectSkill,
}: {
  readonly source: PluginSourceSummary;
  readonly canManage: boolean;
  readonly busyKeys: ReadonlySet<string>;
  readonly armedRemoveKey: string | null;
  readonly expandedPlugins: ReadonlySet<string>;
  readonly onSync: () => void;
  readonly onInstallAll: () => void;
  readonly onArmRemove: () => void;
  readonly onConfirmRemove: () => void;
  readonly onInstallPlugin: (plugin: PluginCatalogItem) => void;
  readonly onUninstallPlugin: (plugin: PluginCatalogItem) => void;
  readonly onTogglePlugin: (plugin: PluginCatalogItem, enabled: boolean) => void;
  readonly onToggleSkillsExpanded: (pluginKey: string) => void;
  readonly onInspectSkill: (skill: PluginSkillBrief) => void;
}) {
  const gt = useGT();
  const syncing = busyKeys.has(`sync:${source.id}`);
  const installingAll = busyKeys.has(`install-all:${source.id}`);
  const removing = busyKeys.has(`remove-source:${source.id}`);
  const addingSource = busyKeys.has(`add-source:${source.id}`);
  const sourceBusy = syncing || installingAll || removing || addingSource;
  const removeArmed = armedRemoveKey === `source:${source.id}`;
  const uninstalledCount = source.plugins.filter((plugin) => !plugin.installed).length;
  const shortSha = source.commitSha ? source.commitSha.slice(0, 7) : null;

  return (
    <div className="divide-y divide-border/50">
      <div className="flex flex-wrap items-start justify-between gap-3 px-3 py-3 sm:px-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {source.kind === "git" ? (
              <FolderGit2Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            ) : (
              <FolderIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            )}
            <h3 className="text-sm font-semibold text-foreground">{source.name}</h3>
            <Badge size="sm" variant="secondary">
              {repoTypeLabel(source.repoType)}
            </Badge>
            {!source.managed ? (
              <Badge size="sm" variant="info">
                <T>Detected locally</T>
              </Badge>
            ) : null}
            {shortSha ? (
              <Badge size="sm" variant="outline">
                <GitCommitHorizontalIcon aria-hidden />
                <span className="font-mono">{shortSha}</span>
              </Badge>
            ) : null}
          </div>
          <p className="break-all font-mono text-xs text-muted-foreground">{source.urlOrPath}</p>
          {source.error ? (
            <p className="text-xs text-destructive-foreground">{source.error}</p>
          ) : null}
        </div>

        {canManage && source.managed ? (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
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

      {source.plugins.length === 0 ? (
        <div className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          <T>No plugins found in this source.</T>
        </div>
      ) : (
        <div className="divide-y divide-border/40 bg-muted/15">
          {source.plugins.map((plugin) => {
            const pluginKey = `${source.id}:${plugin.name}`;
            const pluginBusy = busyKeys.has(`plugin:${source.id}:${plugin.name}`) || sourceBusy;
            const expanded = expandedPlugins.has(pluginKey);
            return (
              <PluginCatalogRow
                key={plugin.pluginId}
                plugin={plugin}
                canManage={canManage}
                busy={pluginBusy}
                expanded={expanded}
                onInstall={() => onInstallPlugin(plugin)}
                onUninstall={() => onUninstallPlugin(plugin)}
                onToggle={(enabled) => onTogglePlugin(plugin, enabled)}
                onToggleExpanded={() => onToggleSkillsExpanded(pluginKey)}
                onInspectSkill={onInspectSkill}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

function PluginCatalogRow({
  plugin,
  canManage,
  busy,
  expanded,
  onInstall,
  onUninstall,
  onToggle,
  onToggleExpanded,
  onInspectSkill,
}: {
  readonly plugin: PluginCatalogItem;
  readonly canManage: boolean;
  readonly busy: boolean;
  readonly expanded: boolean;
  readonly onInstall: () => void;
  readonly onUninstall: () => void;
  readonly onToggle: (enabled: boolean) => void;
  readonly onToggleExpanded: () => void;
  readonly onInspectSkill: (skill: PluginSkillBrief) => void;
}) {
  const gt = useGT();
  const title = plugin.displayName ?? plugin.name;

  return (
    <div className="px-3 py-2.5 sm:px-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <PackageIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="text-sm font-medium text-foreground">{title}</span>
            {plugin.version ? (
              <Badge size="sm" variant="outline">
                {`v${plugin.version}`}
              </Badge>
            ) : null}
            {plugin.category ? (
              <Badge size="sm" variant="secondary">
                {plugin.category}
              </Badge>
            ) : null}
          </div>

          {plugin.description ? (
            <p className="max-w-2xl text-xs leading-normal text-muted-foreground">
              {plugin.description}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {plugin.skills.length > 0 ? (
              <Badge
                size="sm"
                variant="outline"
                render={
                  <button type="button" aria-expanded={expanded} onClick={onToggleExpanded} />
                }
              >
                {expanded ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
                <BookOpenIcon aria-hidden />
                {gt`${plural(
                  { count: plugin.skills.length },
                  {
                    one: part`${{ count: plugin.skills.length }} skill`,
                    other: part`${{ count: plugin.skills.length }} skills`,
                  },
                )}`}
              </Badge>
            ) : null}
            {plugin.hookCount > 0 ? (
              <Badge size="sm" variant="outline">
                <WebhookIcon aria-hidden />
                {gt`${plural(
                  { count: plugin.hookCount },
                  {
                    one: part`${{ count: plugin.hookCount }} hook`,
                    other: part`${{ count: plugin.hookCount }} hooks`,
                  },
                )}`}
              </Badge>
            ) : null}
            {plugin.mcpServerNames.length > 0 ? (
              <SharedTooltipTrigger
                label={plugin.mcpServerNames.join(", ")}
                render={
                  <span
                    tabIndex={0}
                    className="inline-flex rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                <Badge size="sm" variant="outline">
                  <WrenchIcon aria-hidden />
                  {gt`${plural(
                    { count: plugin.mcpServerNames.length },
                    {
                      one: part`${{ count: plugin.mcpServerNames.length }} MCP`,
                      other: part`${{ count: plugin.mcpServerNames.length }} MCPs`,
                    },
                  )}`}
                </Badge>
              </SharedTooltipTrigger>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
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
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  aria-busy={busy}
                  onClick={onUninstall}
                >
                  <T>Uninstall</T>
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

      {expanded && plugin.skills.length > 0 ? (
        <div className="mt-2.5 grid gap-1 border-s border-border/60 ps-3">
          {plugin.skills.map((skill) => (
            <button
              key={skill.path}
              type="button"
              onClick={() => onInspectSkill(skill)}
              className="flex w-full cursor-pointer items-start justify-between gap-2 rounded-md px-2 py-1.5 text-start transition-colors hover:bg-accent/50"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs font-medium text-foreground">{skill.name}</span>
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
                  <p className="line-clamp-2 text-xs text-muted-foreground">{skill.description}</p>
                ) : null}
              </div>
              <EyeIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            </button>
          ))}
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
  onToggle,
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
  readonly onToggle: (enabled: boolean) => void;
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
        <div className="flex items-center gap-2">
          <Switch
            size="sm"
            checked={skill.enabled}
            disabled={!canManage || busy}
            aria-label={gt`Enable ${{ skill: skill.name }}`}
            onCheckedChange={(checked) => onToggle(checked)}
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
